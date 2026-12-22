import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import { formatCompactNumber } from '../utils/format.ts';

export * from './replayLogic.ts';

export function EquityCurveSvg({
  points,
  initialCapital,
  benchmarkCloses,
  strategyCurve,
  maskDates,
}: {
  points: Array<{ date: string; equity: number }>;
  initialCapital: number;
  benchmarkCloses?: number[];
  strategyCurve?: number[];
  maskDates?: boolean;
}): VNode {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (!points || points.length < 2) {
    return (
      <div class="tv-card tv-muted" style={{ textAlign: 'center', padding: '24px 12px' }}>
        推进 K 线或完成首笔交易后，这里将实时绘制账户净值、买入持有基准、同轨策略曲线与水下回撤。
      </div>
    );
  }
  const w = 720;
  const h = 128;
  const padX = 8;
  const padY = 12;

  const benchBase = benchmarkCloses && benchmarkCloses[0] > 0 ? benchmarkCloses[0] : 0;
  const benchEq =
    benchBase > 0 && benchmarkCloses
      ? points.map((_, i) => initialCapital * ((benchmarkCloses[Math.min(i, benchmarkCloses.length - 1)] || benchBase) / benchBase))
      : null;

  const stratEq =
    strategyCurve && strategyCurve.length >= 2
      ? points.map((_, i) => strategyCurve[Math.min(i, strategyCurve.length - 1)] ?? initialCapital)
      : null;

  let minEq = initialCapital;
  let maxEq = initialCapital;
  const ddPcts: number[] = [];
  let peak = initialCapital;
  for (let i = 0; i < points.length; i++) {
    const eq = points[i].equity;
    if (eq > peak) peak = eq;
    ddPcts.push(peak > 0 ? ((eq - peak) / peak) * 100 : 0);
    if (eq < minEq) minEq = eq;
    if (eq > maxEq) maxEq = eq;
    if (benchEq) {
      if (benchEq[i] < minEq) minEq = benchEq[i];
      if (benchEq[i] > maxEq) maxEq = benchEq[i];
    }
    if (stratEq) {
      if (stratEq[i] < minEq) minEq = stratEq[i];
      if (stratEq[i] > maxEq) maxEq = stratEq[i];
    }
  }
  const span = Math.max(1, maxEq - minEq);
  const toX = (idx: number) => padX + (idx / Math.max(1, points.length - 1)) * (w - padX * 2);
  const toY = (eq: number) => padY + (1 - (eq - minEq) / span) * (h - padY * 2);

  const lineCoords = points.map((p, i) => `${toX(i).toFixed(1)},${toY(p.equity).toFixed(1)}`).join(' ');
  const benchCoords = benchEq ? benchEq.map((eq, i) => `${toX(i).toFixed(1)},${toY(eq).toFixed(1)}`).join(' ') : null;
  const stratCoords = stratEq ? stratEq.map((eq, i) => `${toX(i).toFixed(1)},${toY(eq).toFixed(1)}`).join(' ') : null;

  const baseY = toY(initialCapital);
  const lastEq = points[points.length - 1].equity;
  const stroke = lastEq >= initialCapital ? 'var(--tv-up)' : 'var(--tv-down)';
  const areaCoords = `${padX},${h - padY} ${lineCoords} ${toX(points.length - 1).toFixed(1)},${h - padY}`;

  const activeIdx = hoverIdx !== null ? Math.max(0, Math.min(points.length - 1, hoverIdx)) : points.length - 1;
  const activePt = points[activeIdx];
  const activeRet = ((activePt.equity - initialCapital) / Math.max(1, initialCapital)) * 100;
  const activeBenchRet = benchEq ? ((benchEq[activeIdx] - initialCapital) / Math.max(1, initialCapital)) * 100 : null;
  const activeStratRet = stratEq ? ((stratEq[activeIdx] - initialCapital) / Math.max(1, initialCapital)) * 100 : null;

  return (
    <div class="tv-equity-wrap">
      <div class="tv-equity-legend tv-tnum">
        <span>
          <span class="tv-muted">{maskDates ? `T+${activeIdx + 1}` : String(activePt.date).slice(0, 10)}</span>
          {' · 模拟净值 '}
          <b class={activeRet >= 0 ? 'tv-up' : 'tv-down'}>
            ¥{formatCompactNumber(activePt.equity, 0)} ({activeRet >= 0 ? '+' : ''}{activeRet.toFixed(2)}%)
          </b>
        </span>
        <span>
          回撤 <b class="tv-down">{ddPcts[activeIdx].toFixed(2)}%</b>
        </span>
        {activeBenchRet !== null && (
          <span class="tv-muted">
            持有基准 <b>{activeBenchRet >= 0 ? '+' : ''}{activeBenchRet.toFixed(2)}%</b>
          </span>
        )}
        {activeStratRet !== null && (
          <span style={{ color: 'var(--tv-accent)' }}>
            同轨策略 <b>{activeStratRet >= 0 ? '+' : ''}{activeStratRet.toFixed(2)}%</b>
          </span>
        )}
      </div>

      <svg
        class="tv-equity-svg"
        viewBox={`0 0 ${w} ${h}`}
        preserveAspectRatio="none"
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
          setHoverIdx(Math.round(ratio * (points.length - 1)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      >
        <line x1={padX} y1={baseY} x2={w - padX} y2={baseY} stroke="var(--tv-border-strong)" stroke-dasharray="4 4" stroke-width="1" />
        <polygon points={areaCoords} fill={lastEq >= initialCapital ? 'var(--tv-up-bg)' : 'var(--tv-down-bg)'} />
        {benchCoords && (
          <polyline fill="none" stroke="var(--tv-muted)" stroke-width="1.3" stroke-dasharray="4 3" points={benchCoords} />
        )}
        {stratCoords && (
          <polyline fill="none" stroke="var(--tv-accent)" stroke-width="1.5" points={stratCoords} />
        )}
        <polyline fill="none" stroke={stroke} stroke-width="2.1" points={lineCoords} />
        {hoverIdx !== null && (
          <line
            x1={toX(activeIdx)}
            y1={0}
            x2={toX(activeIdx)}
            y2={h}
            stroke="var(--tv-text-strong)"
            stroke-dasharray="2 2"
            stroke-width="1"
          />
        )}
      </svg>
    </div>
  );
}
