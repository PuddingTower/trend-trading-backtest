/**
 * 策略用指标。全部为纯函数、无随机、无当前时间 —— 回测必须可复现。
 * 输出统一为与 bars 等长的数组，暖机期为 null：让「数据不足」显式可见，
 * 而不是悄悄用 0 参与计算（0 会让 ATR/波动仓位算出荒谬的大仓位）。
 */

import { atr, trueRanges } from '../analysis/common.js';

export { atr, trueRanges };

export function sma(values, period) {
  const n = Array.isArray(values) ? values.length : 0;
  const out = new Array(n).fill(null);
  const p = Math.floor(Number(period));
  if (!(p > 0) || n < p) return out;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += values[i];
    if (i >= p) sum -= values[i - p];
    if (i >= p - 1) out[i] = sum / p;
  }
  return out;
}

export function ema(values, period) {
  const n = Array.isArray(values) ? values.length : 0;
  const out = new Array(n).fill(null);
  const p = Math.floor(Number(period));
  if (!(p > 0) || n < p) return out;
  const k = 2 / (p + 1);
  let seed = 0;
  for (let i = 0; i < p; i++) seed += values[i];
  out[p - 1] = seed / p;
  for (let i = p; i < n; i++) out[i] = values[i] * k + out[i - 1] * (1 - k);
  return out;
}

/** MACD：DIF=EMA(f)-EMA(s)，DEA=EMA(DIF,signal)，柱=2*(DIF-DEA)（国内软件惯例）。 */
export function macd(closes, { fast = 12, slow = 26, signal = 9 } = {}) {
  const ef = ema(closes, fast), es = ema(closes, slow);
  const dif = closes.map((_, i) => (ef[i] === null || es[i] === null ? null : ef[i] - es[i]));
  const compact = dif.filter(v => v !== null);
  const deaCompact = ema(compact, signal);
  const dea = new Array(closes.length).fill(null);
  let j = 0;
  for (let i = 0; i < dif.length; i++) if (dif[i] !== null) { dea[i] = deaCompact[j++]; }
  const hist = dif.map((v, i) => (v === null || dea[i] === null ? null : (v - dea[i]) * 2));
  return { dif, dea, hist };
}

export function boll(closes, { period = 20, mult = 2 } = {}) {
  const mid = sma(closes, period);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    let s = 0;
    for (let j = i - period + 1; j <= i; j++) s += (closes[j] - mid[i]) ** 2;
    const sd = Math.sqrt(s / period);
    upper[i] = mid[i] + mult * sd;
    lower[i] = mid[i] - mult * sd;
  }
  return { mid, upper, lower };
}

/** Donchian 通道：用**上一根为止**的 N 根极值，不含当前 bar —— 否则等于用今天的最高价决定今天的突破。 */
export function donchian(bars, period = 20) {
  const upper = new Array(bars.length).fill(null);
  const lower = new Array(bars.length).fill(null);
  for (let i = period; i < bars.length; i++) {
    let hi = -Infinity, lo = Infinity;
    for (let j = i - period; j < i; j++) {   // 注意 j < i：排除当前 bar
      if (bars[j].high > hi) hi = bars[j].high;
      if (bars[j].low < lo) lo = bars[j].low;
    }
    upper[i] = hi; lower[i] = lo;
  }
  return { upper, lower, mid: upper.map((u, i) => (u === null || lower[i] === null ? null : (u + lower[i]) / 2)) };
}

export function rsi(closes, period = 14) {
  const n = Array.isArray(closes) ? closes.length : 0;
  const out = new Array(n).fill(null);
  const p = Math.floor(Number(period));
  if (!(p > 0) || n <= p) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= p; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let ag = gain / p, al = loss / p;
  out[p] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (let i = p + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * (p - 1) + (d > 0 ? d : 0)) / p;
    al = (al * (p - 1) + (d < 0 ? -d : 0)) / p;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

export function kdj(bars, { period = 9, k = 3, d = 3 } = {}) {
  const kv = new Array(bars.length).fill(null);
  const dv = new Array(bars.length).fill(null);
  const jv = new Array(bars.length).fill(null);
  for (let i = period - 1; i < bars.length; i++) {
    let hi = -Infinity, lo = Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      if (bars[j].high > hi) hi = bars[j].high;
      if (bars[j].low < lo) lo = bars[j].low;
    }
    const rsv = hi === lo ? 50 : (bars[i].close - lo) / (hi - lo) * 100;
    kv[i] = i === period - 1 ? rsv : (kv[i - 1] * (k - 1) + rsv) / k;
    dv[i] = i === period - 1 ? kv[i] : (dv[i - 1] * (d - 1) + kv[i]) / d;
    jv[i] = 3 * kv[i] - 2 * dv[i];
  }
  return { k: kv, d: dv, j: jv };
}

/** 上一根为止的 N 根最高/最低（突破判定用，不含当前 bar）。 */
export function priorExtreme(bars, period, field) {
  const n = Array.isArray(bars) ? bars.length : 0;
  const out = new Array(n).fill(null);
  const p = Math.floor(Number(period));
  if (!(p > 0) || n <= p) return out;
  for (let i = p; i < n; i++) {
    let v = field === 'high' ? -Infinity : Infinity;
    for (let j = i - p; j < i; j++) v = field === 'high' ? Math.max(v, bars[j].high) : Math.min(v, bars[j].low);
    out[i] = v;
  }
  return out;
}

/** 交叉检测：上穿/下穿，null 暖机期不参与。 */
export function crosses(a, b) {
  const n = Math.min(a.length, b.length);
  const up = new Array(n).fill(false), dn = new Array(n).fill(false);
  for (let i = 1; i < n; i++) {
    if (a[i] === null || b[i] === null || a[i - 1] === null || b[i - 1] === null) continue;
    up[i] = a[i - 1] <= b[i - 1] && a[i] > b[i];
    dn[i] = a[i - 1] >= b[i - 1] && a[i] < b[i];
  }
  return { up, dn };
}

/** 简单均值（直接吃 bar 数组的某个字段），量能过滤用。不足周期为 null。 */
export function fieldSma(bars, field, period) {
  return sma(bars.map(b => (b && Number.isFinite(b[field]) ? b[field] : 0)), period);
}

/** N 根涨幅（ROC）。基期数据不足给 null，不当成 0%。 */
export function roc(values, period) {
  const n = Array.isArray(values) ? values.length : 0;
  const out = new Array(n).fill(null);
  const p = Math.floor(Number(period));
  if (!(p > 0) || n <= p) return out;
  for (let i = p; i < n; i++) {
    const base = values[i - p];
    if (Number.isFinite(base) && base !== 0 && Number.isFinite(values[i])) out[i] = values[i] / base - 1;
  }
  return out;
}

/**
 * ADX（Wilder 原版：DMI + DX 的 N 期平滑）。
 * 趋势策略的"当前有没有趋势"就靠它 —— 突破在无趋势的震荡里胜率会掉到很低，
 * 但 ADX 是滞后指标，所以只当过滤器用，不用它择时。
 */
export function adx(bars, period = 14) {
  const n = bars.length;
  const out = new Array(n).fill(null);
  if (n <= period + 1) return { adx: out, plus: new Array(n).fill(null), minus: new Array(n).fill(null) };
  const pdm = new Array(n).fill(0), mdm = new Array(n).fill(0), trs = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const dn = bars[i - 1].low - bars[i].low;
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
    trs[i] = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
  }
  // Wilder 平滑：第一期为求和，其后 new = prev - prev/N + cur
  let tr = 0, pd = 0, md = 0;
  for (let i = 1; i <= period; i++) { tr += trs[i]; pd += pdm[i]; md += mdm[i]; }
  const plus = new Array(n).fill(null), minus = new Array(n).fill(null), dx = new Array(n).fill(null);
  const smooth = (i) => {
    tr = tr - tr / period + trs[i];
    pd = pd - pd / period + pdm[i];
    md = md - md / period + mdm[i];
    if (!(tr > 0)) return;
    plus[i] = 100 * pd / tr;
    minus[i] = 100 * md / tr;
    const sum = plus[i] + minus[i];
    dx[i] = sum > 0 ? 100 * Math.abs(plus[i] - minus[i]) / sum : 0;
  };
  for (let i = period + 1; i < n; i++) smooth(i);
  // ADX = DX 的 Wilder 平滑
  let acc = 0, cnt = 0;
  for (let i = 0; i < n; i++) {
    if (dx[i] === null) continue;
    if (cnt < period) { acc += dx[i]; cnt++; if (cnt === period) out[i] = acc / period; continue; }
    acc = out[i - 1] * (period - 1) + dx[i];
    out[i] = acc / period;
  }
  return { adx: out, plus, minus };
}

/** 序列是否在上行：与 period 根前比。斜率判定比"逐根都在涨"宽容，趋势本来就是有回调的。 */
export function rising(values, period = 21) {
  return values.map((v, i) => (v === null || i < period || values[i - period] === null || !Number.isFinite(values[i - period])
    ? null : v > values[i - period]));
}

/**
 * 日线聚合成周线（ISO 周，周一为一周起点）。
 * 多周期共振只能用**已收完的周**：本根日线所在的那一周还没走完，拿它的收盘价决策就是未来函数。
 * 返回 { weekly, weekIdx, firstDailyOfWeek }：weekIdx[i] = 第 i 根日线属于第几个周。
 */
export function toWeekly(bars) {
  const weekly = [], weekIdx = new Array(bars.length).fill(null);
  const keyOf = (d) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d));
    if (!m) return null;
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    const dow = (new Date(t).getUTCDay() + 6) % 7;
    return new Date(t - dow * 86400000).toISOString().slice(0, 10);
  };
  let cur = null, curKey = null;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], k = keyOf(b.date);
    if (k === null) continue;
    if (k !== curKey) {
      if (cur) weekly.push(cur);
      curKey = k;
      cur = { date: k, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0, startDaily: i, endDaily: i };
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume || 0;
      cur.endDaily = i;
    }
    weekIdx[i] = weekly.length;            // 它自己那一周还没进 weekly，所以 index = 现有长度
  }
  if (cur) weekly.push(cur);
  return { weekly, weekIdx };
}

/** 距 N 根内高点/低点的百分比位置（Minervini 的"接近新高 / 远离低点"两条）。 */
export function priorRange(bars, period) {
  const hi = new Array(bars.length).fill(null), lo = new Array(bars.length).fill(null);
  for (let i = period - 1; i < bars.length; i++) {
    let h = -Infinity, l = Infinity;
    for (let j = i - period + 1; j <= i; j++) { h = Math.max(h, bars[j].high); l = Math.min(l, bars[j].low); }
    hi[i] = h; lo[i] = l;
  }
  return { hi, lo };
}
