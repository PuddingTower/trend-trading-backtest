import type { VNode } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import type { DrawingToolKind } from '../engine/chart/RiskCorridor.ts';
import type { ReplayMarket, ReplayPresetItem } from './replayHelpers.tsx';

const ICON_PROPS = {
  width: 18,
  height: 18,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.8,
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
  onClose,
  onSelect,
}: {
  open: boolean;
  market: ReplayMarket;
  presets: ReplayPresetItem[];
  onClose: () => void;
  onSelect: (code: string, targetMarket: ReplayMarket) => void;
}): VNode | null {
  const [query, setQuery] = useState('');
  const [filterMarket, setFilterMarket] = useState<'all' | ReplayMarket>('all');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return presets.filter((item) => {
      if (filterMarket !== 'all' && item.market !== filterMarket) return false;
      if (!q) return true;
      return (
        item.code.toLowerCase().includes(q) ||
        item.name.toLowerCase().includes(q) ||
        item.exchange.toLowerCase().includes(q) ||
        item.tag.toLowerCase().includes(q)
      );
    });
  }, [presets, query, filterMarket]);

  if (!open) return null;

  const submitRaw = (e: Event) => {
    e.preventDefault();
    const raw = query.trim();
    if (!raw) return;
    if (filtered.length > 0 && raw.length < 4) {
      onSelect(filtered[0].code, filtered[0].market);
      onClose();
      return;
    }
    const isFut = /^[A-Za-z]{1,3}\d{0,4}$/.test(raw);
    onSelect(isFut ? raw.toUpperCase() : raw, isFut ? 'futures' : 'ashare');
    onClose();
  };

  return (
    <div class="tv-modal-backdrop" onClick={onClose}>
      <div class="tv-modal" role="dialog" aria-modal="true" aria-label="代码搜索" onClick={(e) => e.stopPropagation()}>
        <div class="tv-modal-head">
          <span>搜索品种代码 · A股 / ETF / 国内期货主连</span>
          <button type="button" class="tv-btn tv-btn-sm" onClick={onClose}>ESC</button>
        </div>

        <form class="tv-modal-search" onSubmit={submitRaw}>
          <input
            autoFocus
            placeholder="输入任意代码或中文名称，如 RB0 / AU0 / 600519 / 588000 / 螺纹钢..."
            value={query}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
          <button type="submit" class="tv-btn tv-btn-sm tv-btn-primary">直接载入</button>
        </form>

        <div class="tv-row" style={{ padding: '8px 14px', borderBottom: '1px solid var(--tv-border)' }}>
          <div class="tv-wrap">
            {([
              ['all', '全部市场'],
              ['futures', '期货 T+0'],
              ['ashare', 'A股 / ETF T+1'],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                type="button"
                class={`tv-btn tv-btn-sm ${filterMarket === k ? 'is-active' : ''}`}
                onClick={() => setFilterMarket(k)}
              >
                {label}
              </button>
            ))}
          </div>
          <span class="tv-muted" style={{ fontSize: '11.5px' }}>
            当前账户：{market === 'futures' ? '期货保证金' : 'A股现货'} · 共 {filtered.length} 个快捷标的
          </span>
        </div>

        <div class="tv-modal-list">
          {filtered.slice(0, 60).map((item) => (
            <button
              key={`${item.market}_${item.code}`}
              type="button"
              class="tv-watch-row"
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
                <span class={`tv-legend-pill ${item.market === 'futures' ? 'is-warn' : ''}`}>
                  {item.market === 'futures' ? '期货' : 'A股'}
                </span>
              </div>
            </button>
          ))}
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
    { key: 'showMA', name: '均线组 MA 5 / 10 / 20', desc: '零 Math.log 列式预缓存均线，120fps 缩放无卡顿' },
    { key: 'showMA60', name: '60日生命线 (MA60)', desc: '中期趋势过滤基准线' },
    { key: 'corridorEnabled', name: '交互式 2N 止损走廊 (画线即风控)', desc: '主图直接上下拖拽入场/止损/止盈线，0ms 反算手数与盈亏比' },
    { key: 'showVP', name: '筹码分布 Volume Profile (POC / VAH / VAL)', desc: '基于已揭示区间严格因果计算筹码峰与价值区' },
    { key: 'showSupertrend', name: 'SuperTrend 趋势止损轨 (10, 3)', desc: '动态 ATR 趋势追踪通道，变色指示趋势切换' },
    { key: 'showPivots', name: 'Pivot 关键摆动高低位', desc: '仅显示已右侧确认的关键支撑阻力位，零未来函数' },
    { key: 'showStrategyLinks', name: '规则引擎同轨成交连线', desc: '在同一 K 线图叠加对比规则引擎进出场因果连线' },
  ];

  return (
    <div class="tv-modal-backdrop" onClick={onClose}>
      <div class="tv-modal" role="dialog" aria-modal="true" aria-label="技术指标与图层" onClick={(e) => e.stopPropagation()}>
        <div class="tv-modal-head">
          <span>技术指标与叠加图层（全因果零前视）</span>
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
                <span class={`tv-btn tv-btn-sm ${on ? 'tv-btn-primary' : ''}`}>{on ? '已开启' : '关闭'}</span>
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
    ['Space / →', '单步推进下一根 K 线（逐根回放核心）'],
    ['Shift + →', '连续推进 5 根 K 线'],
    ['←', '回退上一根 K 线（仅查看/调整视角）'],
    ['P', '播放 / 暂停自动回放'],
    ['B', '快捷买入做多（按当前 2N 建议手数 + 自动挂括号止损止盈）'],
    ['S', '快捷卖出做空（仅期货 T+0 模式）'],
    ['X', '一键平仓（A股严格校验 T+1 与跌停板）'],
    ['Z', '撤销上一步委托'],
    ['/', '打开全局代码搜索框 (Symbol Search)'],
    ['V / W / E / Q', '切换 指针 / 水平线 / 趋势线段 / 射线'],
    ['C / F / D / R', '切换 平行通道 / 斐波那契 / 测量尺 / 2N止损走廊'],
    ['M', '开关 OHLC 强磁吸'],
    ['Delete / Backspace', '删除当前选中的画线'],
    ['双击右价格轴', '重置纵轴自动缩放 (Auto Scale)'],
    ['双击主图', '回到最新一根 K 线位置'],
  ];

  return (
    <div class="tv-modal-backdrop" onClick={onClose}>
      <div class="tv-modal" role="dialog" aria-modal="true" aria-label="快捷键一览" onClick={(e) => e.stopPropagation()}>
        <div class="tv-modal-head">
          <span>键盘快捷键（肌肉记忆复盘操作）</span>
          <button type="button" class="tv-btn tv-btn-sm" onClick={onClose}>关闭</button>
        </div>
        <div class="tv-modal-list">
          {rows.map(([k, desc]) => (
            <div key={k} class="tv-row" style={{ padding: '7px 10px', borderBottom: '1px solid var(--tv-border)' }}>
              <span class="tv-kbd">{k}</span>
              <span style={{ color: 'var(--tv-text)', fontSize: '12.5px' }}>{desc}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
