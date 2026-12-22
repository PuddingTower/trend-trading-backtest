import type { VNode } from 'preact';
import { useEffect } from 'preact/hooks';
import { LEGACY_REDIRECT_SPECS } from '../router/legacyRedirects';
import {
  cockpitActions,
  useCockpitStore,
  type DensityMode,
  type DisclosureLayer,
  type FreshnessStatus,
} from '../store/cockpitStore';

const LAYER_OPTIONS: ReadonlyArray<{ value: DisclosureLayer; label: string }> = [
  { value: 'L0', label: 'L0 极简' },
  { value: 'L1', label: 'L1 扫描' },
  { value: 'L2', label: 'L2 全量 (默认)' },
];

const DENSITY_OPTIONS: ReadonlyArray<{ value: DensityMode; label: string }> = [
  { value: 'spacious', label: '宽松 (默认)' },
  { value: 'standard', label: '标准' },
  { value: 'compact', label: '高密' },
];

function getFreshnessMeta(status: FreshnessStatus, latencyMs: number): {
  cls: string;
  label: string;
} {
  if (status === 'LIVE') {
    return { cls: 'fresh-live', label: `● LIVE · ${latencyMs}ms` };
  }
  if (status === 'STALE') {
    return { cls: 'fresh-stale', label: '○ STALE' };
  }
  return { cls: 'fresh-delayed', label: '◐ DELAYED' };
}

export function SystemDrawer(): VNode | null {
  const state = useCockpitStore();

  useEffect(() => {
    if (!state.systemDrawerOpen || typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cockpitActions.setSystemDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [state.systemDrawerOpen]);

  if (!state.systemDrawerOpen) return null;

  const closeDrawer = () => {
    cockpitActions.setSystemDrawerOpen(false);
  };

  const freshMeta = getFreshnessMeta(state.freshness.status, state.freshness.latencyMs);
  const transportText = state.freshness.hasLocalBackend
    ? '本地代理 127.0.0.1:8080 可用 (含 /api/kline 与 OCR)'
    : 'GitHub Pages 纯静态三级降级 (东财直连 → 腾讯/新浪，零 /api 404)';

  return (
    <div
      class="sys-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeDrawer();
      }}
    >
      <div
        class="sys-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="系统与外链 · Candle Ledger v2.0"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="sys-drawer-head">
          <span>系统与外链 · Candle Ledger v2.0</span>
          <button
            type="button"
            class="action-btn"
            onClick={closeDrawer}
            aria-label="关闭系统抽屉"
          >
            ×
          </button>
        </div>

        <section class="sys-section">
          <div class="sys-section-title">主题与夜盘</div>
          <div class="sys-seg" role="group" aria-label="主题与夜盘">
            <button
              type="button"
              class={`sys-seg-btn${state.theme === 'light' ? ' is-active' : ''}`}
              aria-pressed={state.theme === 'light'}
              onClick={() => cockpitActions.setTheme('light')}
            >
              Stripe Light (默认)
            </button>
            <button
              type="button"
              class={`sys-seg-btn${state.theme === 'dark' ? ' is-active' : ''}`}
              aria-pressed={state.theme === 'dark'}
              onClick={() => cockpitActions.setTheme('dark')}
            >
              Night Dark (期货夜盘)
            </button>
          </div>
        </section>

        <section class="sys-section">
          <div class="sys-section-title">涨跌配色</div>
          <div class="sys-seg" role="group" aria-label="涨跌配色">
            <button
              type="button"
              class={`sys-seg-btn${state.upDownMode === 'cn' ? ' is-active' : ''}`}
              aria-pressed={state.upDownMode === 'cn'}
              onClick={() => cockpitActions.setUpDownMode('cn')}
            >
              A股红涨绿跌 (▲红/▼绿)
            </button>
            <button
              type="button"
              class={`sys-seg-btn${state.upDownMode === 'intl' ? ' is-active' : ''}`}
              aria-pressed={state.upDownMode === 'intl'}
              onClick={() => cockpitActions.setUpDownMode('intl')}
            >
              国际绿涨红跌 (▲绿/▼红)
            </button>
          </div>
        </section>

        <section class="sys-section">
          <div class="sys-section-title">信息密度与渐进披露</div>
          <div class="sys-seg" role="group" aria-label="信息披露层级" style={{ marginBottom: '8px' }}>
            {LAYER_OPTIONS.map((opt) => {
              const active = state.layer === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  class={`sys-seg-btn${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  onClick={() => cockpitActions.setLayer(opt.value)}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div class="sys-seg" role="group" aria-label="界面密度" style={{ marginBottom: '8px' }}>
            {DENSITY_OPTIONS.map((opt) => {
              const active = state.density === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  class={`sys-seg-btn${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  onClick={() => cockpitActions.setDensity(opt.value)}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            class="action-btn tabular-nums"
            onClick={() => cockpitActions.resetPaneWidths()}
          >
            重置栏宽 (240 / 296)
          </button>
        </section>

        <section class="sys-section">
          <div class="sys-section-title">数据链路与新鲜度</div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              flexWrap: 'wrap',
              marginBottom: '6px',
            }}
          >
            <span class={`fresh-badge ${freshMeta.cls} tabular-nums`}>{freshMeta.label}</span>
            <span class="mono tabular-nums" style={{ fontSize: '12px' }}>
              交易日 {state.freshness.tradeDate || '--'}
            </span>
          </div>
          <div
            class="mono tabular-nums"
            style={{ fontSize: '11px', opacity: 0.78, marginBottom: '6px' }}
          >
            更新时间: {state.freshness.updatedAt || '--'}
          </div>
          {state.freshness.staleReason && (
            <div
              style={{
                fontSize: '12px',
                lineHeight: 1.45,
                marginBottom: '8px',
                color: state.freshness.status === 'STALE' ? 'var(--veto)' : 'var(--warn)',
                fontWeight: 600,
              }}
            >
              {state.freshness.status === 'STALE' ? '⚠ ' : '◐ '}
              {state.freshness.staleReason}
            </div>
          )}
          <div style={{ fontSize: '12px', lineHeight: 1.5, opacity: 0.88, marginBottom: '8px' }}>
            {transportText}
          </div>
          <button
            type="button"
            class="action-btn"
            disabled={state.loadingData}
            onClick={() => void cockpitActions.refreshData()}
          >
            {state.loadingData ? '正在刷新实时快照...' : '刷新实时快照'}
          </button>
        </section>

        <section class="sys-section">
          <div class="sys-section-title">外部仓库与独立终端入口</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '10px' }}>
            <a
              class="ext-link-btn"
              href="./replay.html"
              style={{ borderColor: 'var(--accent)', color: 'var(--accent)', fontWeight: 600 }}
            >
              ▶ 独立专业回测终端 (Candle Replay Pro) ↗
            </a>
            <a
              class="ext-link-btn"
              href="https://github.com/PuddingTower/trend-trading-backtest"
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub 开源仓库 ↗
            </a>
            <a
              class="ext-link-btn"
              href="https://puddingtower.github.io/bili-nightwatch/"
              target="_blank"
              rel="noopener noreferrer"
            >
              B站云端夜巡阅览室 ↗
            </a>
          </div>
          <div class="legacy-grid" aria-label="历史 HTML 兼容路由对照">
            {LEGACY_REDIRECT_SPECS.map((spec) => (
              <div
                key={spec.filename}
                class="legacy-link"
                style={{ gap: '6px' }}
                title={`${spec.title} (${spec.filename} → #${spec.defaultRoute})`}
              >
                <span
                  class="mono"
                  style={{
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {spec.filename}
                </span>
                <span
                  class="mono"
                  style={{
                    flexShrink: 0,
                    fontSize: '10.5px',
                    opacity: 0.72,
                  }}
                >
                  → #{spec.defaultRoute}
                </span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

export default SystemDrawer;
