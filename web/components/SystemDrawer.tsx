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
import { HardwareLed, Icon, type LedTone } from './Icons';

const LAYER_OPTIONS: ReadonlyArray<{ value: DisclosureLayer; label: string }> = [
  { value: 'L0', label: 'L0 极简' },
  { value: 'L1', label: 'L1 扫描' },
  { value: 'L2', label: 'L2 全量' },
];

const DENSITY_OPTIONS: ReadonlyArray<{ value: DensityMode; label: string }> = [
  { value: 'spacious', label: '宽松' },
  { value: 'standard', label: '标准' },
  { value: 'compact', label: '高密' },
];

function getFreshnessMeta(
  status: FreshnessStatus,
  latencyMs: number,
): { cls: string; led: LedTone; label: string } {
  if (status === 'LIVE') {
    return { cls: 'fresh-live', led: 'live', label: `LIVE · ${latencyMs}ms` };
  }
  if (status === 'STALE') {
    return { cls: 'fresh-stale', led: 'veto', label: 'STALE' };
  }
  return { cls: 'fresh-delayed', led: 'warn', label: 'DELAYED' };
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
    ? '本地代理 127.0.0.1:8080 可用（支持 /api/kline 与 OCR）'
    : '纯静态多源直连模式（东财直连 → 腾讯 / 新浪自动回退）';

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
        aria-label="系统设置与数据链路"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="sys-drawer-head">
          <div>
            <div class="sys-head-title">系统设置与数据链路</div>
            <div class="sys-head-sub type-engraved">CANDLE LEDGER · OPTICAL PRECISION</div>
          </div>
          <button
            type="button"
            class="topbar-icon-btn"
            onClick={closeDrawer}
            aria-label="关闭系统抽屉"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <section class="sys-section">
          <div class="sys-section-title">光学主题</div>
          <div class="sys-seg" role="group" aria-label="光学主题">
            <button
              type="button"
              class={`sys-seg-btn${state.theme === 'dark' ? ' is-active' : ''}`}
              aria-pressed={state.theme === 'dark'}
              onClick={() => cockpitActions.setTheme('dark')}
            >
              <Icon name="moon" size={13} />
              <span>Obsidian 深色</span>
            </button>
            <button
              type="button"
              class={`sys-seg-btn${state.theme === 'light' ? ' is-active' : ''}`}
              aria-pressed={state.theme === 'light'}
              onClick={() => cockpitActions.setTheme('light')}
            >
              <Icon name="sun" size={13} />
              <span>Alabaster 浅色</span>
            </button>
          </div>
        </section>

        <section class="sys-section">
          <div class="sys-section-title">市场涨跌极性</div>
          <div class="sys-seg" role="group" aria-label="市场涨跌极性">
            <button
              type="button"
              class={`sys-seg-btn${state.upDownMode === 'cn' ? ' is-active' : ''}`}
              aria-pressed={state.upDownMode === 'cn'}
              onClick={() => cockpitActions.setUpDownMode('cn')}
            >
              红涨绿跌 (▲红 / ▼绿)
            </button>
            <button
              type="button"
              class={`sys-seg-btn${state.upDownMode === 'intl' ? ' is-active' : ''}`}
              aria-pressed={state.upDownMode === 'intl'}
              onClick={() => cockpitActions.setUpDownMode('intl')}
            >
              绿涨红跌 (▲绿 / ▼红)
            </button>
          </div>
        </section>

        <section class="sys-section">
          <div class="sys-section-title">披露层级与界面密度</div>
          <div class="sys-seg" role="group" aria-label="信息披露层级">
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

          <div class="sys-seg" role="group" aria-label="界面密度">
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
            <Icon name="sliders" size={14} />
            <span>重置三栏默认宽度 (272 / 312)</span>
          </button>
        </section>

        <section class="sys-section">
          <div class="sys-section-title">数据链路与新鲜度</div>
          <div class="sys-fresh-row">
            <span class={`fresh-badge ${freshMeta.cls} tabular-nums`}>
              <HardwareLed tone={freshMeta.led} size={6} />
              <span>{freshMeta.label}</span>
            </span>
            <span class="mono tabular-nums sys-meta-line">
              交易日 {state.freshness.tradeDate || '--'}
            </span>
          </div>
          <div class="mono tabular-nums sys-meta-line">
            更新时间：{state.freshness.updatedAt || '--'}
          </div>
          {state.freshness.staleReason ? (
            <div
              class={`sys-stale-box ${
                state.freshness.status === 'STALE' ? 'tone-veto' : 'tone-warn'
              }`}
            >
              <Icon name="alertTriangle" size={14} />
              <span>{state.freshness.staleReason}</span>
            </div>
          ) : null}
          <div class="sys-transport-note">{transportText}</div>
          <button
            type="button"
            class="action-btn"
            disabled={state.loadingData}
            onClick={() => void cockpitActions.refreshData()}
          >
            <Icon name="refresh" size={14} />
            <span>{state.loadingData ? '刷新实时快照中...' : '刷新实时快照'}</span>
          </button>
        </section>

        <section class="sys-section">
          <div class="sys-section-title">独立终端与外部链接</div>
          <div class="sys-link-stack">
            <a class="ext-link-btn ext-link-primary" href="./replay.html">
              <Icon name="replay" size={14} />
              <span>回放终端 (Replay)</span>
              <Icon name="arrowUpRight" size={13} />
            </a>
            <a
              class="ext-link-btn"
              href="https://github.com/PuddingTower/trend-trading-backtest"
              target="_blank"
              rel="noopener noreferrer"
            >
              <Icon name="externalLink" size={13} />
              <span>GitHub 开源仓库</span>
            </a>
            <a
              class="ext-link-btn"
              href="https://puddingtower.github.io/bili-nightwatch/"
              target="_blank"
              rel="noopener noreferrer"
            >
              <Icon name="externalLink" size={13} />
              <span>B 站云端夜巡阅览室</span>
            </a>
          </div>
          <div class="legacy-grid" aria-label="历史 HTML 兼容路由对照">
            {LEGACY_REDIRECT_SPECS.map((spec) => (
              <div
                key={spec.filename}
                class="legacy-link"
                title={`${spec.title} (${spec.filename} -> #${spec.defaultRoute})`}
              >
                <span class="legacy-file mono">{spec.filename}</span>
                <span class="legacy-target mono">#{spec.defaultRoute}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

export default SystemDrawer;
