/**
 * 共享保证金池的组合引擎（补「已知边界」里"组合不共享保证金池"这一条）。
 *
 * 与 core/portfolio.js 的分工是有意保留两套的，不是重复实现：
 *   portfolio.js —— 各品种按权重分到一份资金，各自独立跑，再把权益按日期拼起来。
 *                   快、可并行、适合寻优里反复评估组合参数。
 *   本文件       —— **一个账户、一份现金池**。一个品种浮盈释放的保证金，下一根就能被
 *                   另一个品种的追保用上；总敞口越线时按风险大小排序强平，而不是各账户各自爆掉。
 *
 * 撮合与出场的触发判定不重新实现，走 core/orders.js —— 出场优先级/跳空按开盘成交这些口径
 * 一旦在两个引擎里长得不一样，组合回测和单品种回测就永远对不上账。
 *
 * 已知简化（都写在返回值 note 里，不装作是完整清算系统）：
 *   - 东财日线不带结算价时用收盘价代理；新浪日线的 settlement 字段可用时优先用它；
 *   - 不做跨品种对冲保证金优惠（国内交易所对套利持仓有减免，这里全额占用，偏保守）。
 *
 * 部分平仓与金字塔加仓走 core/orders 的同一套 qtyLots / ADD 判定：
 * 条件单平多少、加多少由订单自己说，引擎只负责按比例释放保证金、摊开仓费。
 */

import { DIR } from './backtestEngine.js';
import { ORDER_KIND, evalExitOrders, evalAddOrders, ratchetStop, makeBracket, pyramidScales } from './orders.js';
import { roundTick } from '../markets/marketRules.js';
import { atrRiskSize, notionalSize, volTargetSize, annualizedVol } from './sizing.js';
import { atr } from '../analysis/common.js';
import { sqrtImpactPrice, participationCapLots } from './impact.js';

const round2 = (v) => Math.round(v * 100) / 100;
/** 只有杠杆品种才有保证金结算/强平；A股现货 marginRate=1，不适用。 */
const isLeveragedSpec = (spec) => (spec?.marginRate ?? 0.1) < 1 - 1e-9;

export class PortfolioEngine {
  /**
   * @param {Array} entries [{symbol,name,bars,spec,rules,strategy,params,allowShort?}]
   * @param {Object} opts {capital, sizing:'atr'|'notional'|'volTarget', riskPct, atrMult,
   *                       atrLen, targetVolPct, maxMarginPct, maintenanceRatio, slippageTicks,
   *                       stopPct/targetRr?}
   */
  constructor(entries, opts = {}) {
    this.entries = (entries || []).filter(e => e && e.bars && e.bars.length > 20 && e.strategy);
    this.o = {
      capital: 1_000_000, sizing: 'notional', riskPct: 0.01, atrMult: 2, atrLen: 14,
      targetVolPct: 0.10, maxMarginPct: 0.6, maintenanceRatio: 0.75, slippageTicks: 1,
      stopPct: null, targetRr: null, takeProfitFraction: null,
      reentryCooldownBars: 3, ...opts
    };
    this.pyramid = opts.pyramid && opts.pyramid.maxAdds > 0
      ? { stepPct: 0.02, decay: 0.5, ...opts.pyramid } : null;
    this.trades = [];
    this.equityCurve = [];
    this.adds = 0;
    this._settledReal = 0;
    this._settledProxy = 0;
    this.rejected = { boardLock: 0, boardLockClose: 0, suspended: 0, suspendedClose: 0,
                      cash: 0, margin: 0, sizingZero: 0, marginCalls: 0, reentryBlocked: 0 };
    this.rejects = [];
    this.notices = [];
    this._pendingLiquidation = false;
  }

  get ready() { return this.entries.length > 0; }

  /**
   * 平仓侧的板锁/停牌闸门 —— 与单品种引擎同一条口径。
   * 两个引擎对"封死的板上能不能平仓"给出不同答案，组合回测和单品种回测就永远对不上账。
   */
  _limitBaseFor(entry, i) {
    if (!Number.isInteger(i) || i <= 0) return null;
    const prev = entry.bars?.[i - 1];
    if (!prev) return null;
    if (entry.spec?.market === 'futures' && Number.isFinite(prev.settlement) && prev.settlement > 0) {
      return prev.settlement;
    }
    return prev.close ?? null;
  }

  _closingAllowed(entry, px, i, dir, sealRef, entryIdx = null) {
    const bar = entry.bars[i];
    if (!bar) return { ok: false, bucket: 'suspendedClose', reason: '当天没有这根 bar（停牌或未上市），出不了' };
    if (bar.suspended) return { ok: false, bucket: 'suspendedClose', reason: '停牌日不可成交' };
    if (entry.rules?.tPlus1 && Number.isInteger(entryIdx) && entryIdx >= 0 && entryIdx < entry.bars.length) {
      if (String(bar.date).slice(0, 10) === String(entry.bars[entryIdx].date).slice(0, 10)) {
        return { ok: false, bucket: 'tPlus1', reason: 'T+1：当日买入不可当日卖出' };
      }
    }
    if (!entry.rules || (bar.stalePrevClose && entry.spec?.market !== 'futures')) return { ok: true };
    const side = dir === DIR.LONG ? 'sell' : 'buy';
    const ref = Number.isFinite(sealRef) ? sealRef : (side === 'sell' ? bar.low : bar.high);
    const gate = entry.rules.canFillAt(side, px, this._limitBaseFor(entry, i), { closing: true, sealRef: ref });
    return gate.ok ? { ok: true } : { ok: false, bucket: 'boardLockClose', reason: gate.reason };
  }

  _noteReject(date, symbol, gate, label) {
    this.rejected[gate.bucket] = (this.rejected[gate.bucket] || 0) + 1;
    this.rejects.push({ date, symbol, kind: gate.bucket, reason: `${label}：${gate.reason}` });
  }

  _slip(price, side, tick) {
    const t = tick || 1;
    const steps = (this.o.slippageTicks || 0) * t;
    const p = side === 'buy' ? price + steps : price - steps;
    const dec = String(t).includes('.') ? (String(t).split('.')[1] || '').length : 0;
    return Number(p.toFixed(dec));
  }

  /** 与单品种引擎同一条成交约束：不穿出当根 high/low，再叠加因果 L2 平方根冲击，最后按涨跌停板限价。 */
  _fillPrice(entry, raw, i, side, lots = null) {
    const tick = entry.spec.tick || 1;
    let px = this._slip(raw, side, tick);
    const bar = entry.bars?.[i];
    if (!bar) return px;
    px = side === 'buy' ? Math.min(px, bar.high) : Math.max(px, bar.low);
    if (this.o.impact && Number(this.o.impact.eta) > 0 && Number.isFinite(lots) && lots > 0 && Number.isFinite(bar.volume) && bar.volume > 0) {
      const qtyPerLot = entry.spec.qtyPerLot ?? (entry.rules && typeof entry.rules.lotSize === 'function' ? entry.rules.lotSize() : 1);
      const participation = (lots * qtyPerLot) / bar.volume;
      // 严格因果：冲击波动率只看截至 i-1 的历史，绝不偷看当根收盘
      const prevAnnVol = i > 0 ? entry.volSeries?.[i - 1] : null;
      const dailyVol = Number.isFinite(prevAnnVol) && prevAnnVol > 0
        ? prevAnnVol / Math.sqrt(entry.periodsPerYear || 252)
        : null;
      if (Number.isFinite(dailyVol) && dailyVol > 0) {
        const imp = sqrtImpactPrice({
          price: px,
          dailyVol,
          participation,
          eta: Number(this.o.impact.eta),
          delta: Number(this.o.impact.delta) > 0 ? Number(this.o.impact.delta) : 0.5,
        });
        px = side === 'buy' ? px + imp : px - imp;
      }
    }
    const base = this._limitBaseFor(entry, i);
    const lim = Number(entry.spec.limitPct);
    if (entry.rules && base && lim > 0 && !(bar.stalePrevClose && entry.spec.market === 'ashare')) {
      const up = roundTick(base * (1 + lim), tick);
      const dn = roundTick(base * (1 - lim), tick);
      px = side === 'buy' ? Math.min(px, up) : Math.max(px, dn);
    }
    return px;
  }

  _fee(spec, price, lots, { sell = false, closeToday = false } = {}) {
    if (!spec || !Number.isFinite(price) || !Number.isFinite(lots) || !(price > 0) || !(lots > 0)) return 0;
    if (spec.market === 'futures') {
      const plan = closeToday && spec.closeTodayFee ? spec.closeTodayFee : spec.fee;
      if (!plan) return 0;
      const raw = plan.mode === 'rate' ? price * spec.multiplier * lots * plan.value : plan.value * lots;
      return Math.round(raw * 100) / 100;
    }
    const notional = price * spec.multiplier * lots;
    let fee = 0;
    if (spec.fee) {
      fee = spec.fee.mode === 'rate' ? notional * spec.fee.value : spec.fee.value * lots;
      if (spec.fee.min) fee = Math.max(fee, spec.fee.min);
    }
    const stampRate = typeof spec.stampTax === 'number' ? spec.stampTax : spec.stampTax?.value;
    if (sell && Number.isFinite(stampRate) && stampRate > 0) fee += notional * stampRate;
    const transferRate = typeof spec.transferFee === 'number' ? spec.transferFee : spec.transferFee?.value;
    if (Number.isFinite(transferRate) && transferRate > 0) fee += notional * transferRate;
    return Math.round(fee * 100) / 100;
  }

  /** 权益 = 共享现金 + 各品种占用保证金 + 各品种浮动盈亏（用该日收盘价盯市）。 */
  _equity(cash, positions, priceOf) {
    let eq = cash;
    for (const p of positions.values()) {
      if (!p.pos) continue;
      const price = priceOf(p);
      eq += p.pos.margin + (p.pos.dir === DIR.LONG ? price - p.pos.lastSettle : p.pos.lastSettle - price) * p.spec.multiplier * p.pos.lots;
    }
    return eq;
  }

  /**
   * 信号 → 条件单。优先用 sig.orders，其次 sig.stop/sig.target，最后才用组合层的
   * stopPct / targetRr 兜底。与 BacktestEngine 的口径一致：信号给了就不要再叠一层全局括号单，
   * 否则同一根 bar 上两条止盈单谁先成交取决于遍历顺序。
   */
  _buildOrders(sig, dir, entryPrice, lots) {
    const orders = [];
    const qtyOf = (o) => {
      const q = o.qtyLots ?? o.qty;
      return (q === null || q === undefined) ? lots : Math.max(1, Math.min(lots, Math.round(q)));
    };
    if (Array.isArray(sig?.orders) && sig.orders.length) {
      for (const o of sig.orders) {
        if (!o || ![ORDER_KIND.STOP, ORDER_KIND.TARGET, ORDER_KIND.ADD].includes(o.kind)) continue;
        if (!(Number(o.price) > 0)) continue;
        orders.push({ ...o, qtyLots: qtyOf(o) });
      }
    } else {
      if (sig?.stop !== null && sig?.stop !== undefined) orders.push({ kind: ORDER_KIND.STOP, price: sig.stop, qtyLots: lots, label: '止损' });
      if (sig?.target !== null && sig?.target !== undefined) orders.push({ kind: ORDER_KIND.TARGET, price: sig.target, qtyLots: lots, label: '止盈' });
    }
    if (!orders.some(o => o.kind === ORDER_KIND.STOP || o.kind === ORDER_KIND.TARGET)) {
      const b = makeBracket({ entryPrice, dir, stopPct: this.o.stopPct, rr: this.o.targetRr });
      if (b.ok) for (const o of b.orders) orders.push({ ...o, qtyLots: lots });
    }
    // 分批止盈：只平目标单的一部分，剩下的继续带止损跑
    const frac = Number(sig?.takeProfitFraction ?? this.o.takeProfitFraction);
    if (Number.isFinite(frac) && frac > 0 && frac < 1) {
      const t = orders.find(o => o.kind === ORDER_KIND.TARGET);
      if (t && t.qtyLots >= lots) t.qtyLots = Math.max(1, Math.min(lots - 1, Math.floor(lots * frac)));
    }
    if (sig?.trail !== null && sig?.trail !== undefined) orders.trailPrice = sig.trail;
    if (sig?.trailPct || sig?.trailAtr) orders.trailCfg = { pct: sig.trailPct, atr: sig.trailAtr };
    else if (this.o.trailPct) orders.trailCfg = { pct: this.o.trailPct };
    if (this.pyramid) {
      const scales = pyramidScales(this.pyramid.maxAdds, this.pyramid.decay);
      scales.forEach((w, k) => {
        const off = this.pyramid.stepPct * (k + 1);
        orders.push({
          kind: ORDER_KIND.ADD,
          price: Math.round((dir === DIR.LONG ? entryPrice * (1 + off) : entryPrice * (1 - off)) * 1e4) / 1e4,
          qtyLots: Math.max(1, Math.floor(lots * w)),
          label: `加仓${k + 1}`
        });
      });
    }
    return orders;
  }

  _desiredLots(entry, equity, price, atrValue, vol) {
    const spec = entry.spec;
    const s = this.o.sizing;
    if (s === 'atr') {
      return atrRiskSize({ equity, atrValue, atrMult: this.o.atrMult, multiplier: spec.multiplier, riskPct: this.o.riskPct });
    }
    if (s === 'volTarget') {
      return volTargetSize({ equity, price, multiplier: spec.multiplier, vol, targetVolPct: this.o.targetVolPct });
    }
    return notionalSize({ equity, price, multiplier: spec.multiplier, marginRate: spec.marginRate ?? 0.1, pct: this.o.notionalPct ?? 0.2 });
  }

  run() {
    // 出错时也要给出完整的空结构：调用方普遍会直接 res.rejects.map(...)，
    // 只回一个 {error} 会让上层崩在 undefined 上，而不是读到那句人话错误。
    if (!this.ready) {
      return {
        error: '没有可用品种（每个品种需要 >20 根 bar 和一个策略）',
        trades: [], equityCurve: [], rejects: [], notices: [],
        rejected: { ...this.rejected }, finalEquity: this.o.capital, capital: this.o.capital,
        symbols: [], note: ''
      };
    }
    const o = this.o;

    // 每个品种：因果信号序列、ATR 序列、逐根回看的年化波动率、完整时间戳（含分钟钟点）→下标
    const S = this.entries.map(e => {
      const signals = e.strategy.signals(e.bars, e.params) || [];
      const a = atr(e.bars, o.atrLen);
      const closes = e.bars.map(b => b.close);
      const py = e.periodsPerYear || 252;
      // 波动率序列必须逐根只回看：以前这里是「拿全序列末尾 120 根算一次」再复用给每一天，
      // 等于 2010 年的仓位按 2025 年的波动率来定 —— 那是未来函数，不是近似。
      const volSeries = closes.map((_, k) => annualizedVol(closes.slice(Math.max(0, k - 119), k + 1), py));
      return {
        ...e, signals, atrSeries: a, volSeries,
        idxOf: new Map(e.bars.map((b, i) => [String(b.date), i])),
        pos: null
      };
    });
    const calendar = [...new Set(S.flatMap(s => s.bars.map(b => String(b.date))))].sort();

    let cash = o.capital;
    let wasCashNegative = false;
    const positions = new Map(S.map((s, i) => [i, s]));
    const priceOf = (s) => s._lastClose ?? s.bars[0].close;
    const priceAtOpen = (s, date) => {
      const i = s.idxOf.get(date);
      return i !== undefined ? s.bars[i].open : (s._lastClose ?? s.bars[0].close);
    };

    for (let d = 0; d < calendar.length; d++) {
      const date = calendar[d];

      // ---- 0. 昨日收盘挂起的强平，在本日开盘执行（不是昨日收盘成交） ----
      cash = this._liquidateAtOpen(date, d, cash, positions, priceAtOpen);

      for (const s of positions.values()) {
        const i = s.idxOf.get(date);
        if (i === undefined) continue;              // 今天没有这根 bar（停牌或未上市）：什么也不做
        const bar = s.bars[i];
        s._lastClose = bar.close;
        s._lastBar = bar;
        const spec = s.spec, rules = s.rules;

        // ---- 1. 上一根的信号在本根开盘成交（严格先于本根盘中高低点条件单与突破加仓） ----
        const sig = i > 0 ? s.signals[i - 1] : null;
        const pendingTrail = (sig && sig.trail !== undefined && sig.trail !== null) ? sig.trail : null;
        if (sig) {
          const want = sig.dir ?? 0;
          const skipDirClose = want === 0 && sig.closeDir && s.pos && sig.closeDir !== s.pos.dir;
          if (s.pos && want !== s.pos.dir && !skipDirClose) {
            const px = this._fillPrice(s, bar.open, i, s.pos.dir === DIR.LONG ? 'sell' : 'buy', s.pos.lots);
            const gate = this._closingAllowed(s, px, i, s.pos.dir, bar.open, s.pos.entryIdx);
            if (gate.ok) {
              cash = this._close(s, px, i, want === 0 ? 'signal_close' : 'signal_reverse', cash, date);
            } else {
              // 平不掉就不反手：下面开仓分支要求 !s.pos，仓位还在自然跳过
              this._noteReject(date, s.symbol, gate, want === 0 ? '信号平仓' : '信号反手');
            }
          }
          if (want !== 0 && !s.pos) {
            const allowShort = s.allowShort ?? (spec.market === 'futures');
            if (want === DIR.SHORT && !allowShort) {
              this.rejected.shortDisabled = (this.rejected.shortDisabled || 0) + 1;
            } else if ((s.blockedUntilDay ?? -1) > d) {
              this.rejected.reentryBlocked++;
              this.rejects.push({ date, symbol: s.symbol, kind: 'reentryBlocked', reason: `被强平后 ${o.reentryCooldownBars ?? 3} 日内限制开仓` });
            } else {
              const gate = rules ? rules.canOpen(want) : { ok: true };
              if (!gate.ok) { this.rejects.push({ date, symbol: s.symbol, kind: 'open', reason: gate.reason }); }
              else {
                const side = want === DIR.LONG ? 'buy' : 'sell';
                const px = this._fillPrice(s, bar.open, i, side);
                const prevClose = this._limitBaseFor(s, i);
                // 前收盘失效（停牌太久）时不套用板锁：仅适用于 A股复牌；期货按上一日结算价定板
                const stale = (bar.stalePrevClose || bar.gapNaturalDays > 8) && spec.market !== 'futures';
                const lock = (rules && !stale) ? rules.canFillAt(side, px, prevClose, { closing: false, sealRef: bar.open }) : { ok: true };
                if (bar.suspended) { this.rejected.suspended++; this.rejects.push({ date, symbol: s.symbol, kind: 'suspended', reason: '停牌日不可成交' }); }
                else if (!lock.ok) { this.rejected.boardLock++; this.rejects.push({ date, symbol: s.symbol, kind: 'boardLock', reason: lock.reason }); }
                else {
                  const equity = this._equity(cash, positions, priceOf);
                  const atrValue = s.atrSeries[i - 1] ?? null;
                  // 与 atrValue 同一口径：成交发生在本根开盘，能看见的只有上一根收盘为止的信息
                  const volValue = s.volSeries[i - 1] ?? null;
                  let lots = this._desiredLots(s, equity, px, atrValue, volValue);
                  if (this.o.impact && this.o.impact.maxParticipation > 0) {
                    const qtyPerLot = spec.qtyPerLot ?? (rules && typeof rules.lotSize === 'function' ? rules.lotSize() : 1);
                    const capLots = participationCapLots({
                      barVolume: bar.volume, qtyPerLot, maxParticipation: this.o.impact.maxParticipation
                    });
                    if (capLots < lots) this.rejected.participationCapped = (this.rejected.participationCapped || 0) + 1;
                    lots = Math.min(lots, capLots);
                  }
                  const fillPx = (this.o.impact && lots > 0) ? this._fillPrice(s, bar.open, i, side, lots) : px;
                  const marginRate = spec.marginRate ?? 0.1;
                  const marginPerLot = fillPx * spec.multiplier * marginRate;
                  const feePerLot = this._fee(spec, fillPx, 1, {});
                  // 共享池的约束在这里生效：先按"总敞口上限"卡，再按剩余现金卡
                  const marginCap = Math.max(0, equity * o.maxMarginPct - this._usedMargin(positions));
                  while (lots > 0 && lots * (marginPerLot + feePerLot) > Math.min(marginCap, cash)) lots--;
                  if (lots <= 0) {
                    this.rejected.sizingZero++;
                    this.rejects.push({ date, symbol: s.symbol, kind: 'sizing', reason: `风险预算下算不出整手（权益 ${Math.round(equity)}、ATR ${atrValue ?? '—'}、可用 ${Math.round(cash)}）` });
                  } else {
                    const fee = this._fee(spec, fillPx, lots, {});
                    cash -= (fillPx * spec.multiplier * marginRate * lots + fee);
                    const orders = this._buildOrders(sig, want, fillPx, lots);
                    const stopOrder = orders.find(x => x.kind === ORDER_KIND.STOP);
                    s.pos = {
                      dir: want, lots, entryPrice: fillPx, entryIdx: i, entryDate: date, lastSettle: fillPx,
                      margin: fillPx * spec.multiplier * (spec.marginRate ?? 0.1) * lots, feePaid: fee,
                      stop: stopOrder ? stopOrder.price : null,
                      orders,
                      peak: -Infinity, trough: Infinity, reason: sig.reason || 'signal'
                    };
                  }
                }
              }
            }
          }
        }

        // ---- 2. 盘中：移动止损收紧（仅用截至上一根极值）+ 条件单出场（止损优先）+ 金字塔加仓 ----
        if (s.pos) {
          const syncStop = () => {
            if (s.pos.stop === null || s.pos.stop === undefined) return;
            const orders = s.pos.orders || (s.pos.orders = []);
            const so = orders.find(x => x.kind === ORDER_KIND.STOP);
            if (so) so.price = s.pos.stop;
            else orders.push({ kind: ORDER_KIND.STOP, price: s.pos.stop, qtyLots: s.pos.lots, label: '移动止损' });
          };
          if (i > s.pos.entryIdx) {
            const cfg = s.pos.orders?.trailCfg || null;
            let cand = s.pos.orders?.trailPrice ?? null;
            if (cfg) {
              const base = s.pos.dir === DIR.LONG ? s.pos.peak : s.pos.trough;
              const pct = Number(cfg.pct);
              const atrMult = Number(cfg.atr);
              const atrVal = s.atrSeries[i - 1] ?? null;
              if (Number.isFinite(pct) && pct > 0 && Number.isFinite(base)) {
                cand = s.pos.dir === DIR.LONG ? base * (1 - pct) : base * (1 + pct);
              } else if (Number.isFinite(atrMult) && atrMult > 0 && Number.isFinite(atrVal) && atrVal > 0 && Number.isFinite(base)) {
                cand = s.pos.dir === DIR.LONG ? base - atrMult * atrVal : base + atrMult * atrVal;
              }
            }
            if (cand !== null) {
              s.pos.stop = ratchetStop(s.pos.stop ?? null, cand, s.pos.dir);
            }
          }
          if (pendingTrail !== null) {
            s.pos.stop = ratchetStop(s.pos.stop ?? null, pendingTrail, s.pos.dir);
          }
          syncStop();

          if (i > s.pos.entryIdx) {
            const tPlus1Block = rules?.tPlus1 && String(bar.date).slice(0, 10) === String(s.bars[s.pos.entryIdx].date).slice(0, 10);
            if (!tPlus1Block) {
              const { hits } = evalExitOrders(s.pos.orders, bar, s.pos.dir);
              if (hits.length) {
                for (const h of hits) {
                  if (!s.pos) break;
                  const px = this._fillPrice(s, h.price, i, s.pos.dir === DIR.LONG ? 'sell' : 'buy');
                  const sealRef = h.gap ? bar.open : (s.pos.dir === DIR.LONG ? bar.low : bar.high);
                  const gate = this._closingAllowed(s, px, i, s.pos.dir, sealRef);
                  if (!gate.ok) { this._noteReject(date, s.symbol, gate, h.kind); continue; }
                  const lotsToClose = Math.min(s.pos.lots, Math.max(1, Math.round(h.order.qtyLots ?? s.pos.lots)));
                  cash = this._close(s, px, i, h.gap ? `gap_${h.kind}` : h.kind, cash, date, lotsToClose);
                  h.order.qtyLots = 0;                         // 一次性委托：成交过就作废
                  if (s.pos) {
                    // 部分平仓后剩余仓位的止损/止盈单不能还挂着原来的手数
                    for (const other of (s.pos.orders || [])) {
                      if (other !== h.order && other.qtyLots > 0 && other.qtyLots > s.pos.lots) other.qtyLots = s.pos.lots;
                    }
                  }
                }
              } else {
                cash = this._settleAdds(s, bar, i, cash, positions, priceOf);
              }
            }
          }
        }
        if (s.pos) {
          s.pos.peak = Math.max(Number.isFinite(s.pos.peak) ? s.pos.peak : -Infinity, bar.high);
          s.pos.trough = Math.min(Number.isFinite(s.pos.trough) ? s.pos.trough : Infinity, bar.low);
        }
      }

      // ---- 3. 当日无负债结算：仅在交易日末尾执行（支持分钟级时间轴） ----
      const isDayEnd = d === calendar.length - 1 || String(date).slice(0, 10) !== String(calendar[d + 1]).slice(0, 10);
      if (isDayEnd) {
        for (const s of positions.values()) {
          if (!s.pos || !isLeveragedSpec(s.spec)) continue;
          const hasSettlement = Number.isFinite(s._lastBar?.settlement) && s._lastBar.settlement > 0;
          const settle = hasSettlement ? s._lastBar.settlement : s._lastClose;
          if (settle === undefined) continue;
          if (hasSettlement) this._settledReal = (this._settledReal || 0) + 1;
          else this._settledProxy = (this._settledProxy || 0) + 1;
          const segPnl = (s.pos.dir === DIR.LONG ? settle - s.pos.lastSettle : s.pos.lastSettle - settle) * s.spec.multiplier * s.pos.lots;
          const newMargin = settle * s.spec.multiplier * (s.spec.marginRate ?? 0.1) * s.pos.lots;
          const eq = cash + s.pos.margin + segPnl;
          s.pos.margin = round2(newMargin);
          s.pos.lastSettle = settle;
          cash = eq - s.pos.margin;
        }
      }
      const equity = this._equity(cash, positions, priceOf);
      const used = this._usedMargin(positions, true);
      if (used > 0 && equity < used * o.maintenanceRatio) {
        // 收盘判定、次日开盘成交。这里只挂单并留痕；真正平仓在下一交易日的 _liquidateAtOpen。
        this._pendingLiquidation = true;
        this.notices.push({ date, kind: 'liquidation_pending', equity: round2(equity), used: round2(used) });

        // 今天所有杠杆持仓都被板锁/停牌闷住时，如实报"降不了杠杆、带超限敞口过夜"。
        // 这不是成交，只是风险状态；下一交易日开盘仍会继续尝试。
        const victims = [...positions.values()].filter(s => s.pos && isLeveragedSpec(s.spec))
          .sort((a, b) => this._lossSinceEntry(a) - this._lossSinceEntry(b));
        const allBlocked = victims.length > 0 && victims.every(v => {
          const di = v.idxOf.get(date);
          const bar = di !== undefined ? v.bars[di] : null;
          const px = this._fillPrice(v, bar ? bar.close : v._lastClose, di, v.pos.dir === DIR.LONG ? 'sell' : 'buy');
          return !this._closingAllowed(v, px, di, v.pos.dir, bar ? bar.close : v._lastClose).ok;
        });
        if (allBlocked) {
          this.notices.push({
            date, kind: 'liquidation_blocked', equity: round2(equity), used: round2(used),
            symbols: victims.map(s => s.symbol)
          });
        }
      } else if (cash < 0 && used > 0) {
        // 现金为负 = 结算后拿不出钱补足保证金，但权益还撑得住：这是"追加保证金通知"，
        // 不是强平。带 symbol 会让上层误读成某个品种被平了，所以只报账户级字段。
        // 只在"由正转负"那天报一次：追保是一次事件，连续 20 天没补钱不该刷出 20 条通知。
        if (!wasCashNegative) this.notices.push({ date, kind: 'margin_notice', equity: round2(equity), used: round2(used), cash: round2(cash) });
      }
      wasCashNegative = cash < 0;

      this.equityCurve.push({ idx: d, date, equity, cash: round2(cash), margin: round2(used), inPosition: [...positions.values()].some(s => !!s.pos) });
    }

    // 收尾：全部按最后一根收盘平掉，别让浮盈冒充已实现收益
    for (const s of positions.values()) {
      if (!s.pos) continue;
      const lastIdx = s.bars.length - 1;
      cash = this._close(s, s.bars[lastIdx].close, lastIdx, 'end_of_data', cash, calendar[calendar.length - 1]);
    }
    // 期末权益取平仓后的现金：全部持仓了结时权益恒等于现金。
    // 收尾这几笔的 exitDate 就是最后一根 bar，所以它们的手续费属于那一天 ——
    // 曲线最后一个点必须把它算进去，否则「期末权益」和「总收益」会差出一笔费用，
    // 而「期末 = 本金 + Σ净盈亏」这条对账等式也会差出同样的金额（品种越多差得越多）。
    this._endCash = round2(cash);
    const tail = this.equityCurve[this.equityCurve.length - 1];
    if (tail) { tail.equity = this._endCash; tail.cash = this._endCash; tail.margin = 0; tail.inPosition = false; }
    return this._result();
  }

  /**
   * 该品种自建仓以来的盈亏（负数=亏损），用来给强平排序。
   * 不能用"当日浮动"排序：开了逐日盯市以后，结算把当日浮盈转成了现金，
   * lastSettle 被推到当根收盘，当日浮动恒等于 0 —— 排序退化成 Map 的插入顺序，
   * 于是先开的那个品种（哪怕在赚钱）会被首先强平。
   */
  _lossSinceEntry(s) {
    return this._lossAt(s, s._lastClose ?? (s.pos && s.pos.entryPrice));
  }

  /**
   * 金字塔加仓：突破加仓单成交后按手数加权平均成本，保证金/手续费逐笔累加。
   * 资金不足或板锁挡住要记账，不能静默跳过 —— 否则「计划加 3 次」和实际加上的次数对不上。
   */
  _settleAdds(s, bar, idx, cash, positions, priceOf) {
    const pos = s.pos;
    if (!pos || !pos.orders || !pos.orders.some(o => o.kind === ORDER_KIND.ADD)) return cash;
    if (idx <= pos.entryIdx) return cash;
    const adds = evalAddOrders(pos.orders, bar, pos.dir);
    for (const a of adds) {
      if (!s.pos || s.pos !== pos) break;
      if (this.pyramid && (pos.addCount || 0) >= this.pyramid.maxAdds) break;
      if (s.rules?.tPlus1 && String(bar.date).slice(0, 10) === String(s.bars[pos.entryIdx].date).slice(0, 10)) {
        this.rejects.push({ date: bar.date, symbol: s.symbol, kind: 'tPlus1', reason: 'T+1：当日买入不可当日加仓' });
        break;
      }
      const side = pos.dir === DIR.LONG ? 'buy' : 'sell';
      const px = this._fillPrice(s, a.price, idx, side);
      if (bar.suspended) {
        this.rejected.suspended++;
        this.rejects.push({ date: bar.date, symbol: s.symbol, kind: 'suspended', reason: '停牌日不可加仓' });
        continue;
      }
      const stale = (bar.stalePrevClose || bar.gapNaturalDays > 8) && s.spec?.market !== 'futures';
      if (s.rules && !stale) {
        const sealRef = a.gap ? bar.open : (pos.dir === DIR.LONG ? bar.high : bar.low);
        const gate = s.rules.canFillAt(side, px, this._limitBaseFor(s, idx), { closing: false, sealRef });
        if (!gate.ok) {
          this.rejected.boardLock++;
          this.rejects.push({ date: bar.date, symbol: s.symbol, kind: 'boardLock', reason: gate.reason });
          continue;
        }
      }
      let lots = Math.max(1, Math.round(a.order.qtyLots ?? 1));
      const marginRate = s.spec.marginRate ?? 0.1;
      const marginPerLot = px * s.spec.multiplier * marginRate;
      const feePerLot = this._fee(s.spec, px, 1, {});
      const equity = this._equity(cash, positions, priceOf);
      const marginCap = Math.max(0, this.o.maxMarginPct * equity - this._usedMargin(positions));
      while (lots > 0 && lots * (marginPerLot + feePerLot) > Math.min(marginCap, cash)) lots--;
      if (lots <= 0) {
        this.rejected.cash++;
        this.rejects.push({ date: bar.date, symbol: s.symbol, kind: 'cash',
          reason: `加仓资金不足（可用 ${Math.round(cash)}、保证金上限余额 ${Math.round(marginCap)}）` });
        continue;
      }
      const fee = this._fee(s.spec, px, lots, {});
      cash -= (marginPerLot * lots + fee);
      const total = pos.lots + lots;
      const oldLots = pos.lots;
      const base = pos.lastSettle ?? pos.entryPrice;
      pos.lastSettle = Math.round(((base * oldLots + px * lots) / total) * 1e6) / 1e6;
      pos.entryPrice = Math.round(((pos.entryPrice * oldLots + px * lots) / total) * 1e6) / 1e6;
      pos.lots = total;
      pos.margin = round2(pos.margin + marginPerLot * lots);
      pos.feePaid = round2(pos.feePaid + fee);
      pos.addCount = (pos.addCount || 0) + 1;
      // 只把仍有效的止损/止盈单扩到新仓位；已经成交过的单 qtyLots=0，不能借加仓复活
      for (const o of pos.orders) {
        if ((o.kind === ORDER_KIND.STOP || o.kind === ORDER_KIND.TARGET) && o.qtyLots > 0) o.qtyLots = pos.lots;
      }
      a.order.qtyLots = 0;
      this.adds = (this.adds || 0) + 1;
    }
    return cash;
  }

  _lossAt(s, price) {
    if (!s.pos) return 0;
    const p = Number.isFinite(price) ? price : s.pos.entryPrice;
    return (s.pos.dir === DIR.LONG ? p - s.pos.entryPrice : s.pos.entryPrice - p) * s.spec.multiplier * s.pos.lots;
  }

  _usedMargin(positions, onlyLeveraged = false) {
    let m = 0;
    for (const s of positions.values()) {
      if (!s.pos) continue;
      if (onlyLeveraged && !isLeveragedSpec(s.spec)) continue;
      m += s.pos.margin;
    }
    return m;
  }

  /**
   * 次日开盘执行昨日挂起的强平。先看开盘权益是否已回到维持线上（回到就不平），
   * 再按亏损大小逐个平到维持线以内；封板/停牌出不掉就保留挂单，下一交易日继续。
   * 不再用"当日收盘价成交"—— 判定价和成交价在同一根，等于假设你能在收盘那一瞬出掉。
   */
  _liquidateAtOpen(date, d, cash, positions, priceAtOpen) {
    if (!this._pendingLiquidation) return cash;
    const pxOf = (s) => priceAtOpen(s, date);
    const usedOpen = this._usedMargin(positions, true);
    if (usedOpen <= 0) { this._pendingLiquidation = false; return cash; }
    let equity = this._equity(cash, positions, pxOf);
    if (equity >= usedOpen * this.o.maintenanceRatio) {
      this.notices.push({ date, kind: 'liquidation_cancelled', equity: round2(equity), used: round2(usedOpen) });
      this._pendingLiquidation = false;
      return cash;
    }

    let blocked = false;
    while (this._usedMargin(positions, true) > 0) {
      const sorted = [...positions.values()]
        .filter(s => s.pos && isLeveragedSpec(s.spec))
        .sort((a, b) => this._lossAt(a, pxOf(a)) - this._lossAt(b, pxOf(b)));
      if (!sorted.length) break;
      let didClose = false, closedSymbol = null;
      for (const victim of sorted) {
        const di = victim.idxOf.get(date);
        const bar = di !== undefined ? victim.bars[di] : null;
        const ref = bar ? bar.open : (victim._lastClose ?? victim.pos.entryPrice);
        const px = this._fillPrice(victim, ref, di, victim.pos.dir === DIR.LONG ? 'sell' : 'buy');
        const gate = this._closingAllowed(victim, px, di, victim.pos.dir, bar ? bar.open : ref);
        if (!gate.ok) { this._noteReject(date, victim.symbol, gate, '维持线强平'); continue; }
        cash = this._close(victim, px, di, 'margin_call', cash, date);
        victim.blockedUntilDay = d + (this.o.reentryCooldownBars ?? 3);
        this.rejected.marginCalls++;
        didClose = true;
        closedSymbol = victim.symbol;
        break;
      }
      if (!didClose) {
        blocked = true;
        this.notices.push({
          date, kind: 'liquidation_blocked', equity: round2(this._equity(cash, positions, pxOf)),
          used: round2(this._usedMargin(positions, true)), symbols: sorted.map(s => s.symbol)
        });
        break;
      }
      equity = this._equity(cash, positions, pxOf);
      const used = this._usedMargin(positions, true);
      this.notices.push({ date, kind: 'forced_liquidation', symbol: closedSymbol, equity: round2(equity), used: round2(used) });
      if (equity >= used * this.o.maintenanceRatio) break;
    }
    this._pendingLiquidation = blocked;
    return cash;
  }

  /**
   * 平仓。`lotsToClose` 省略/等于持仓手数时是全平；小于就是分批止盈的一部分。
   * 保证金按比例释放、开仓费按比例摊、平仓费按本次手数算 —— 三处必须同一批，
   * 否则部分平仓会把剩余仓位的成本基础算歪，后半段盈亏全是错的。
   */
  _close(s, price, idx, reason, cash, date, lotsToClose = null) {
    const spec = s.spec, pos = s.pos;
    if (!pos) return cash;
    const closing = lotsToClose === null ? pos.lots : Math.max(1, Math.min(pos.lots, Math.round(lotsToClose)));
    const beforeLots = pos.lots;
    const frac = closing / beforeLots;
    const marginReleased = pos.margin * frac;
    const grossRecord = (pos.dir === DIR.LONG ? price - pos.entryPrice : pos.entryPrice - price) * spec.multiplier * closing;
    const grossCash = (pos.dir === DIR.LONG ? price - pos.lastSettle : pos.lastSettle - price) * spec.multiplier * closing;
    const sameDay = idx === pos.entryIdx;
    const exitFee = this._fee(spec, price, closing, { sell: pos.dir === DIR.LONG, closeToday: sameDay });
    const entryFeeShare = pos.feePaid * frac;
    const net = grossRecord - entryFeeShare - exitFee;
    cash += marginReleased + grossCash - exitFee;
    pos.lots -= closing;
    pos.margin = round2(pos.margin - marginReleased);
    pos.feePaid = round2(pos.feePaid - entryFeeShare);
    if (pos.lots <= 0) { pos.lots = 0; pos.margin = 0; pos.feePaid = 0; s.pos = null; }
    this.trades.push({
      symbol: s.symbol, name: s.name, id: this.trades.length + 1,
      dir: pos.dir === DIR.LONG ? 'long' : 'short',
      entryIdx: pos.entryIdx, entryDate: pos.entryDate, entryPrice: pos.entryPrice,
      exitIdx: idx, exitDate: date, exitPrice: price, lots: closing,
      gross: round2(grossRecord), fee: round2(entryFeeShare + exitFee), netPnL: round2(net),
      holdingBars: idx - pos.entryIdx, entryReason: pos.reason, exitReason: reason,
      partial: closing < beforeLots ? true : undefined
    });
    return cash;
  }

  _result() {
    const curve = this.equityCurve;
    const last = curve.length ? curve[curve.length - 1].equity : this.o.capital;
    return {
      trades: this.trades, equityCurve: curve, rejected: { ...this.rejected }, rejects: this.rejects.slice(0, 200),
      notices: this.notices, finalEquity: this._endCash ?? last, capital: this.o.capital,
      symbols: this.entries.map(e => e.symbol),
      sizing: { mode: this.o.sizing, riskPct: this.o.riskPct, atrMult: this.o.atrMult, targetVolPct: this.o.targetVolPct },
      exposure: {
        maxMarginPct: this.o.maxMarginPct,
        peakMargin: Math.max(0, ...curve.map(p => p.margin)),
        settlement: 'futures-forced',
        note: '期货/杠杆品种强制逐日盯市；A股现货不结算、不强平'
      },
      adds: this.adds || 0,
      note: `共享现金池：期货强制逐日盯市、收盘判定强平、次日开盘成交；${this._settledReal
        ? `结算价 ${this._settledReal} 根用交易所价${this._settledProxy ? `、${this._settledProxy} 根缺数据回退收盘价` : ''}`
        : (this._settledProxy ? '结算价用收盘价代理（数据源未提供结算价）' : '本次无期货结算')}；`
        + '不做跨品种对冲保证金优惠（全额占用，偏保守）；部分平仓与金字塔加仓走同一份条件单判定。'
    };
  }
}
