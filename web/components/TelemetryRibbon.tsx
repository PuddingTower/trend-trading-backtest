import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { navigateTo } from '../router/router';
import { useCockpitStore } from '../store/cockpitStore';
import { formatPrice, formatSignedPct } from '../utils/format';
import { HardwareLed } from './Icons';

export interface TelemetryRibbonProps {
  className?: string;
}

function getBeijingClock(): string {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60_000;
  const bj = new Date(utcMs + 8 * 3600_000);
  const hh = String(bj.getHours()).padStart(2, '0');
  const mm = String(bj.getMinutes()).padStart(2, '0');
  const ss = String(bj.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss} CST`;
}

function dirTone(dir: 'up' | 'down' | 'flat'): string {
  if (dir === 'up') return 'tone-up';
  if (dir === 'down') return 'tone-down';
  return 'tone-flat';
}

/**
 * 28px Machined Market Telemetry Pulse Ribbon (visible in L1/L2 on desktop, auto-hidden in L0 & mobile).
 * Surfaces broad market valve, 90-sector breadth, benchmark futures, Arena leader, and live clock.
 */
export function TelemetryRibbon({ className = '' }: TelemetryRibbonProps): VNode {
  const state = useCockpitStore();
  const [clockText, setClockText] = useState<string>(() => getBeijingClock());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const timer = window.setInterval(() => {
      setClockText(getBeijingClock());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const broadGate = state.sectorsIndex?.broadGate;
  const indices = state.portalSnapshot?.indices ?? [];
  const allA = indices.find((idx) => idx.code === '883421') ?? indices[0];
  const futuresList = state.portalSnapshot?.futuresSnap ?? [];
  const featuredFutures = futuresList.slice(0, 2);

  const gridCounts = state.sectorsIndex?.summary?.gridCounts;
  const priorityCount = gridCounts
    ? Number(gridCounts['5'] || 0) +
      Number(gridCounts['6'] || 0) +
      Number(gridCounts['8'] || 0) +
      Number(gridCounts['9'] || 0)
    : null;
  const upCount = state.sectorsIndex?.summary?.upCount;
  const totalSectors = state.sectorsIndex?.summary?.totalSectors ?? state.sectorsIndex?.sectors?.length ?? 90;

  const arenaCnLeader = state.portalSnapshot?.arena?.cn?.[0];
  const arenaFutLeader = state.portalSnapshot?.arena?.futures?.[0];
  const topLeader = arenaCnLeader ?? arenaFutLeader;

  const broadClose = broadGate?.close ?? allA?.close;
  const broadChg = broadGate?.chgPct ?? allA?.chgPct;
  const broadPct = typeof broadChg === 'number' ? formatSignedPct(broadChg) : null;
  const pLineDist = broadGate?.distToPLinePct ?? allA?.pLineDistPct;
  const posCap = broadGate?.posCap ?? state.portalSnapshot?.gate?.sys2?.posCap ?? '≤30%';

  const ledTone =
    state.freshness.status === 'LIVE'
      ? 'live'
      : state.freshness.status === 'DELAYED'
        ? 'warn'
        : 'veto';

  return (
    <div
      class={`telemetry-ribbon l1-only${className ? ` ${className}` : ''}`}
      role="region"
      aria-label="实时市场遥测脉搏带"
    >
      <div class="tr-scroll">
        <button
          type="button"
          class="tr-item"
          title="全 A 宽基指数与对数高压线距离 · 点击跳转今日中枢"
          onClick={() => navigateTo('today')}
        >
          <span class="tr-code mono">883421</span>
          <span class="tr-val tabular-nums">
            {typeof broadClose === 'number' ? formatPrice(broadClose, '883421', 'index') : '--'}
          </span>
          {broadPct ? (
            <span class={`tr-delta tabular-nums ${dirTone(broadPct.dir)}`}>{broadPct.text}</span>
          ) : null}
          {typeof pLineDist === 'number' ? (
            <span class={`tr-tag mono ${pLineDist >= 0 ? 'tone-up' : 'tone-flat'}`}>
              高压线 {pLineDist >= 0 ? '+' : ''}
              {pLineDist.toFixed(2)}%
            </span>
          ) : null}
        </button>

        <span class="tr-divider" aria-hidden="true" />

        <button
          type="button"
          class="tr-item"
          title="三系统总仓位阀门 · 点击查看大盘闸门"
          onClick={() => navigateTo('today')}
        >
          <span class="tr-tag">仓位阀门</span>
          <span class="tr-val mono tone-warn">{posCap}</span>
        </button>

        <span class="tr-divider" aria-hidden="true" />

        <button
          type="button"
          class="tr-item"
          title="90 二级行业九宫格广度 · 点击进入行业雷达"
          onClick={() => navigateTo('radar')}
        >
          <span class="tr-tag">九宫格优先</span>
          <span class="tr-val mono">
            {priorityCount !== null ? `${priorityCount}/${totalSectors}` : '--'}
          </span>
          {typeof upCount === 'number' ? (
            <span class="tr-tag mono">涨 {upCount}</span>
          ) : null}
        </button>

        {featuredFutures.map((fut) => {
          const pct = formatSignedPct(fut.chg);
          return (
            <>
              <span key={`sep:${fut.sym}`} class="tr-divider" aria-hidden="true" />
              <button
                key={fut.sym}
                type="button"
                class="tr-item"
                title={`${fut.name} (${fut.sym}) · 点击进入期货复盘台`}
                onClick={() => navigateTo('workbench', { market: 'futures', query: { symbol: fut.sym } })}
              >
                <span class="tr-code mono">{fut.sym}</span>
                <span class="tr-val tabular-nums">{formatPrice(fut.close, fut.sym, 'futures')}</span>
                <span class={`tr-delta tabular-nums ${dirTone(pct.dir)}`}>{pct.text}</span>
              </button>
            </>
          );
        })}

        {topLeader ? (
          <>
            <span class="tr-divider" aria-hidden="true" />
            <button
              type="button"
              class="tr-item"
              title="赛场当前领跑策略 · 点击进入策略赛场"
              onClick={() => navigateTo('arena')}
            >
              <span class="tr-tag">赛场领跑</span>
              <span class="tr-val">{topLeader.shortName || topLeader.name}</span>
              <span
                class={`tr-delta tabular-nums ${
                  topLeader.totalReturnPct >= 0 ? 'tone-up' : 'tone-down'
                }`}
              >
                {topLeader.totalReturnPct >= 0 ? '▲ +' : '▼ '}
                {topLeader.totalReturnPct.toFixed(2)}%
              </span>
            </button>
          </>
        ) : null}
      </div>

      <div class="tr-clock mono tabular-nums" title={state.freshness.updatedAt || '北京时间'}>
        <HardwareLed tone={ledTone} />
        {state.freshness.tradeDate ? (
          <span class="tr-tag">{state.freshness.tradeDate}</span>
        ) : null}
        <span>{clockText}</span>
      </div>
    </div>
  );
}
