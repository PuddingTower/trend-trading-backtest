import type { VNode } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { Icon } from '../components/Icons.tsx';
import type { DrawingToolKind } from '../engine/chart/RiskCorridor.ts';
import type { ReplayMarket, ReplayPresetItem } from './replayHelpers.tsx';

const ICON_PROPS = {
  width: 17,
  height: 17,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.5,
  'stroke-linecap': 'round' as const,
  'stroke-linejoin': 'round' as const,
};

export function ToolSvg({ kind }: { kind: DrawingToolKind | 'magnet' | 'trash' | 'undo' | 'reset' }): VNode {
  switch (kind) {
    case 'cursor':
      return <svg {...ICON_PROPS}><path d="M12 3v18M3 12h18" stroke-dasharray="2 2" /><circle cx="12" cy="12" r="2" /></svg>;
    case 'corridor':
      return <svg {...ICON_PROPS}><rect x="3" y="4" width="18" height="7" rx="1" /><rect x="3" y="13" width="18" height="7" rx="1" /><path d="M3 12h18" /></svg>;
    case 'segment':
      return <svg {...ICON_PROPS}><line x1="5" y1="19" x2="19" y2="5" /><circle cx="5" cy="19" r="2" /><circle cx="19" cy="5" r="2" /></svg>;
    case 'ray':
      return <svg {...ICON_PROPS}><line x1="4" y1="18" x2="20" y2="6" /><circle cx="4" cy="18" r="2" /><path d="M15 6h5v5" /></svg>;
    case 'hline':
      return <svg {...ICON_PROPS}><line x1="3" y1="12" x2="21" y2="12" /><circle cx="12" cy="12" r="2" /></svg>;
    case 'channel':
      return <svg {...ICON_PROPS}><line x1="4" y1="15" x2="18" y2="5" /><line x1="6" y1="20" x2="20" y2="10" /><line x1="5" y1="17.5" x2="19" y2="7.5" stroke-dasharray="2 2" /></svg>;
    case 'fib':
      return <svg {...ICON_PROPS}><path d="M3 5h18M3 10h18M3 15h18M3 19h18" /></svg>;
    case 'rect':
      return <svg {...ICON_PROPS}><rect x="4" y="6" width="16" height="12" rx="1.5" /></svg>;
    case 'ruler':
      return <svg {...ICON_PROPS}><path d="M4 16L16 4l4 4L8 20z" /><path d="M9 11l2 2M12 8l2 2" /></svg>;
    case 'rrbox':
      return <svg {...ICON_PROPS}><rect x="4" y="4" width="16" height="7" /><rect x="4" y="11" width="16" height="9" /></svg>;
    case 'text':
      return <svg {...ICON_PROPS}><path d="M4 7V4h16v3M12 4v16M9 20h6" /></svg>;
    case 'magnet':
      return <svg {...ICON_PROPS}><path d="M6 4v8a6 6 0 0 0 12 0V4" /><path d="M6 8h3M15 8h3" /></svg>;
    case 'trash':
      return <svg {...ICON_PROPS}><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13" /></svg>;
    case 'undo':
      return <svg {...ICON_PROPS}><path d="M9 14L4 9l5-5" /><path d="M4 9h10a6 6 0 1 1 0 12h-3" /></svg>;
    case 'reset':
      return <svg {...ICON_PROPS}><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /></svg>;
  }
}

export function SymbolSearchModal({
  open,
  market,
  presets,
  pinnedCodes,
  onTogglePin,
  onClose,
  onSelect,
}: {
  open: boolean;
  market: ReplayMarket;
  presets: ReplayPresetItem[];
  pinnedCodes: string[];
  onTogglePin: (code: string) => void;
  onClose: () => void;
  onSelect: (code: string, targetMarket: ReplayMarket) => void;
}): VNode | null {
  const [query, setQuery] = useState('');
  const [filterMarket, setFilterMarket] = useState<'all' | 'pinned' | ReplayMarket>('all');
  const [cursorIdx, setCursorIdx] = useState(0);

  const pinSet = useMemo(() => new Set(pinnedCodes), [pinnedCodes]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = presets.filter((item) => {
      if (filterMarket === 'pinned' && !pinSet.has(item.code)) return false;
      if (filterMarket !== 'all' && filterMarket !== 'pinned' && item.market !== filterMarket) return false;
      if (!q) return true;
      return (
        item.code.toLowerCase().includes(q) ||
        item.name.toLowerCase().includes(q) ||
        item.exchange.toLowerCase().includes(q) ||
        item.tag.toLowerCase().includes(q)
      );
    });
    return list.sort((a, b) => Number(pinSet.has(b.code)) - Number(pinSet.has(a.code)));
  }, [presets, query, filterMarket, pinSet]);

  useEffect(() => {
    setCursorIdx(0);
  }, [query, filterMarket, open]);

  if (!open) return null;

  const visibleRows = filtered.slice(0, 64);

  const submitRaw = (e: Event) => {
    e.preventDefault();
    const raw = query.trim();
    if (visibleRows.length > 0 && cursorIdx >= 0 && cursorIdx < visibleRows.length) {
      const picked = visibleRows[cursorIdx];
      onSelect(picked.code, picked.market);
      onClose();
      return;
    }
    if (!raw) return;
    const isFut = /^[A-Za-z]{1,3}\d{0,4}$/.test(raw);
    onSelect(isFut ? raw.toUpperCase() : raw, isFut ? 'futures' : 'ashare');
    onClose();
  };

  return (
    <div class="tv-modal-backdrop" onClick={onClose}>
      <div class="tv-modal" role="dialog" aria-modal="true" aria-label="代码搜索" onClick={(e) => e.stopPropagation()}>
        <div class="tv-modal-head">
          <span>搜索品种代码 · A 股 / ETF / 国内期货主连</span>
          <button type="button" class="tv-btn tv-btn-sm" onClick={onClose}>ESC</button>
        </div>

        <form class="tv-modal-search" onSubmit={submitRaw}>
          <Icon name="search" size={16} />
          <input
            autoFocus
            placeholder="输入代码或名称，如 RB0 / AU0 / 600519 / 588000 / 螺纹钢..."
            value={query}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setCursorIdx((i) => Math.min(Math.max(0, visibleRows.length - 1), i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setCursorIdx((i) => Math.max(0, i - 1));
              }
            }}
          />
          {query.trim() && (
            <button
              type="button"
              class="tv-btn tv-btn-sm"
              title="将此代码收藏至自选池"
              onClick={() => {
                const raw = query.trim();
                const isFut = /^[A-Za-z]{1,3}\d{0,4}$/.test(raw);
                onTogglePin(isFut ? raw.toUpperCase() : raw);
              }}
            >
              <Icon name="star" size={13} />
              <span>收藏</span>
            </button>
          )}
          <button type="submit" class="tv-btn tv-btn-sm tv-btn-primary">载入</button>
        </form>

        <div class="tv-row" style={{ padding: '8px 14px', borderBottom: '1px solid var(--tv-border)' }}>
          <div class="tv-wrap">
            {([
              ['all', '全部市场'],
              ['pinned', `自选 (${pinnedCodes.length})`],
              ['futures', '期货 T+0'],
              ['ashare', 'A股 / ETF T+1'],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                type="button"
                class={`tv-btn tv-btn-sm${filterMarket === k ? ' is-active' : ''}`}
                onClick={() => setFilterMarket(k)}
              >
                {label}
              </button>
            ))}
          </div>
          <span class="tv-muted" style={{ fontSize: '11.5px' }}>
            当前：{market === 'futures' ? '期货保证金' : 'A股现货'} · {filtered.length} 项
          </span>
        </div>

        <div class="tv-modal-list">
          {visibleRows.map((item, idx) => {
            const pinned = pinSet.has(item.code);
            return (
              <div
                key={`${item.market}_${item.code}`}
                class={`tv-watch-row${idx === cursorIdx ? ' is-selected' : ''}`}
              >
                <button
                  type="button"
                  class={`tv-pin-star${pinned ? ' is-pinned' : ''}`}
                  title={pinned ? '取消收藏' : '加入自选收藏'}
                  onClick={(e) => {
                    e.stopPropagation();
                    onTogglePin(item.code);
                  }}
                >
                  <Icon name={pinned ? 'starFilled' : 'star'} size={13} />
                </button>
                <button
                  type="button"
                  class="tv-watch-main"
                  onClick={() => {
                    onSelect(item.code, item.market);
                    onClose();
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span class="tv-mono" style={{ fontWeight: 700, minWidth: '66px', color: 'var(--tv-text-strong)' }}>
                      {item.code}
                    </span>
                    <span style={{ fontWeight: 600 }}>{item.name}</span>
                    <span class="tv-muted" style={{ fontSize: '11.5px' }}>{item.tag}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span class="tv-legend-pill">{item.exchange}</span>
                    <span class={`tv-legend-pill${item.market === 'futures' ? ' is-warn' : ''}`}>
                      {item.market === 'futures' ? '期货' : 'A股'}
                    </span>
                  </div>
                </button>
              </div>
            );
          })}
          {filtered.length === 0 && (
            <div style={{ padding: '24px', textAlign: 'center' }} class="tv-muted">
              预设池未匹配，按 Enter 可直接按代码「{query}」向实时数据源发起拉取。
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function TextAnnotationModal({
  open,
  defaultText,
  onConfirm,
  onClose,
}: {
  open: boolean;
  defaultText?: string;
  onConfirm: (text: string) => void;
  onClose: () => void;
}): VNode | null {
  const [val, setVal] = useState(defaultText || '关键突破位');
  useEffect(() => {
    if (open) setVal(defaultText || '关键突破位');
  }, [open, defaultText]);

  if (!open) return null;
  return (
    <div class="tv-modal-backdrop" onClick={onClose}>
      <div
        class="tv-modal"
        style={{ maxWidth: '420px' }}
        role="dialog"
        aria-modal="true"
        aria-label="添加图表文字标注"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="tv-modal-head">
          <span>添加图表文字标注</span>
          <button type="button" class="tv-btn tv-btn-sm" onClick={onClose}>ESC</button>
        </div>
        <form
          style={{ padding: '14px', display: 'flex', flexDirection: 'column', gap: '10px' }}
          onSubmit={(e) => {
            e.preventDefault();
            if (val.trim()) onConfirm(val.trim().slice(0, 32));
            onClose();
          }}
        >
          <input
            autoFocus
            class="tv-input"
            maxLength={32}
            placeholder="输入复盘标注，如：假突破诱多 / 缩量回踩买点..."
            value={val}
            onInput={(e) => setVal(e.currentTarget.value)}
          />
          <div class="tv-wrap">
            {['关键突破位', '缩量回踩买点', '假突破诱多', '背离止盈点', '严格2N止损'].map((preset) => (
              <button
                key={preset}
                type="button"
                class="tv-btn tv-btn-sm"
                onClick={() => setVal(preset)}
              >
                {preset}
              </button>
            ))}
          </div>
          <div class="tv-row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" class="tv-btn tv-btn-sm" onClick={onClose}>取消</button>
            <button type="submit" class="tv-btn tv-btn-sm tv-btn-primary">确认标注</button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function IndicatorsModal({
  open,
  flags,
  onToggle,
  onClose,
}: {
  open: boolean;
  flags: {
    showMA: boolean;
    showMA60: boolean;
    showVP: boolean;
    showSupertrend: boolean;
    showPivots: boolean;
    showStrategyLinks: boolean;
    corridorEnabled: boolean;
  };
  onToggle: (key: keyof typeof flags) => void;
  onClose: () => void;
}): VNode | null {
  if (!open) return null;

  const items: Array<{ key: keyof typeof flags; name: string; desc: string }> = [
    { key: 'showMA', name: '均线组 MA 5 / 10 / 20', desc: '列式预缓存均线，120fps 缩放无卡顿' },
    { key: 'showMA60', name: '60日生命线 (MA60)', desc: '中期趋势过滤基准线' },
    { key: 'corridorEnabled', name: '2N 风控走廊（画线即风控）', desc: '主图上下拖拽入场、止损位与止盈线，0ms 反算手数与盈亏比' },
    { key: 'showVP', name: '筹码分布 Volume Profile (POC / VAH / VAL)', desc: '基于已揭示区间严格因果计算筹码峰与价值区' },
    { key: 'showSupertrend', name: 'SuperTrend 趋势止损轨 (10, 3)', desc: '动态 ATR 趋势追踪通道' },
    { key: 'showPivots', name: 'Pivot 关键摆动高低位', desc: '仅显示已右侧确认的关键支撑阻力位，零未来函数' },
    { key: 'showStrategyLinks', name: '规则引擎同轨成交连线', desc: '在同一 K 线图叠加对比规则引擎进出场因果连线' },
  ];

  return (
    <div class="tv-modal-backdrop" onClick={onClose}>
      <div class="tv-modal" role="dialog" aria-modal="true" aria-label="技术指标与图层" onClick={(e) => e.stopPropagation()}>
        <div class="tv-modal-head">
          <span>技术指标与叠加图层（因果零前视）</span>
          <button type="button" class="tv-btn tv-btn-sm" onClick={onClose}>关闭</button>
        </div>
        <div class="tv-modal-list">
          {items.map((it) => {
            const on = flags[it.key];
            return (
              <button key={it.key} type="button" class="tv-watch-row" onClick={() => onToggle(it.key)}>
                <div>
                  <div style={{ fontWeight: 600, color: 'var(--tv-text-strong)' }}>{it.name}</div>
                  <div class="tv-muted" style={{ fontSize: '11.5px' }}>{it.desc}</div>
                </div>
                <span class={`tv-btn tv-btn-sm${on ? ' tv-btn-primary' : ''}`}>{on ? '已开启' : '关闭'}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function ShortcutsModal({ open, onClose }: { open: boolean; onClose: () => void }): VNode | null {
  if (!open) return null;
  const rows: Array<[string, string]> = [
    ['Space / Right', '单步推进下一根 K 线（Shift+Right 快进 5 根）'],
    ['Left', '原子回退上一根 K 线（同步回滚持仓/资金/挂单，Shift+Left 回退 5 根）'],
    ['N', '快进至下一关键事件（挂单成交 / 止损位触发 / T+1开盘 / 满35根刹停）'],
    ['P', '播放 / 暂停自动回放'],
    ['B / S', '快捷市价买多 (B) / 期货卖空 (S)，按 2N 手数自动挂止损位与止盈单'],
    ['X / H', '一键全平 (X) / 一键平半仓 50% (H)'],
    ['G / U', '移至保本位 (G) / 期货 T+0 一键反手 (U)'],
    ['Z', '撤销上一步委托'],
    ['拖拽 SL / TP / 挂单线', '直接在 K 线画布上下拖拽调整止损位、止盈位或预埋进场挂单价'],
    ['/ 或 Ctrl+K', '打开全局代码搜索框'],
    ['O', '沉浸全屏看盘开关'],
    ['V / W / E / Q', '切换指针 / 水平线 / 趋势线段 / 射线'],
    ['C / F / D / R / M', '切换平行通道 / 斐波那契 / 测量尺 / 2N 风控走廊 / OHLC 磁吸'],
    ['Delete / Backspace', '删除当前选中的画线'],
    ['拖入 .csv 文件', '载入通达信 / 文华 / 自定义历史 CSV 行情进行逐根回放'],
  ];

  return (
    <div class="tv-modal-backdrop" onClick={onClose}>
      <div class="tv-modal" role="dialog" aria-modal="true" aria-label="快捷键一览" onClick={(e) => e.stopPropagation()}>
        <div class="tv-modal-head">
          <span>键盘快捷键与交互操作</span>
          <button type="button" class="tv-btn tv-btn-sm" onClick={onClose}>关闭</button>
        </div>
        <div class="tv-modal-list">
          {rows.map(([k, desc]) => (
            <div key={k} class="tv-row" style={{ padding: '7px 10px', borderBottom: '1px solid var(--tv-border)' }}>
              <span class="tv-kbd">{k}</span>
              <span style={{ color: 'var(--tv-text)', fontSize: '12.5px', textAlign: 'right' }}>{desc}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
