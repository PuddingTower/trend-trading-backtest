import { computeRiskAndStressSnapshot, type RiskStressArgs } from './riskStressUtils.ts';

export { computeRiskAndStressSnapshot, type RiskStressArgs };

function readVarPct(varBlock: unknown): string {
  const b = (varBlock || {}) as Record<string, Record<string, unknown>>;
  const raw = b.historical?.var ?? b.parametric?.var;
  return typeof raw === 'number' && Number.isFinite(raw) ? `${(raw * 100).toFixed(2)}%` : '—';
}

function readCvarPct(varBlock: unknown): string {
  const b = (varBlock || {}) as Record<string, Record<string, unknown>>;
  const raw = b.historical?.cvar ?? b.parametric?.cvar;
  return typeof raw === 'number' && Number.isFinite(raw) ? `${(raw * 100).toFixed(2)}%` : '—';
}

export function RiskStressDrawerTab(props: RiskStressArgs) {
  const snap = computeRiskAndStressSnapshot(props);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div class="ws-wrap">
        <span class="badge-pill tabular-nums">95% VaR {readVarPct(snap.risk.var95)}</span>
        <span class="badge-pill tabular-nums">95% CVaR {readCvarPct(snap.risk.var95)}</span>
        <span class="badge-pill tabular-nums">99% VaR {readVarPct(snap.risk.var99)}</span>
        <span class="badge-pill tabular-nums">10日99% {readVarPct(snap.risk.var10d99)}</span>
        {snap.boardLockCloseTotal > 0 && (
          <span class="badge-pill tone-warn tabular-nums">极端窗口跌停锁仓 {snap.boardLockCloseTotal} 次</span>
        )}
        {snap.styleWarning && <span class="badge-pill tone-warn">{snap.styleWarning}</span>}
      </div>
      <div class="ws-table-wrap">
        <table class="ws-table">
          <thead>
            <tr>
              <th>压力场景</th>
              <th>窗口收益率</th>
              <th>最大回撤</th>
              <th>跌停锁仓次数</th>
            </tr>
          </thead>
          <tbody>
            {snap.stressScenarios.length === 0 ? (
              <tr><td colSpan={4} class="ws-muted">当前样本区间未命中 9 大历史黑天鹅窗口</td></tr>
            ) : (
              snap.stressScenarios.map((s) => (
                <tr key={s.id}>
                  <td>{s.name}</td>
                  <td class="tabular-nums">{s.retPct === null ? '—' : `${s.retPct.toFixed(2)}%`}</td>
                  <td class="tabular-nums">{s.maxDDPct === null ? '—' : `-${s.maxDDPct.toFixed(2)}%`}</td>
                  <td class="tabular-nums">{s.boardLockClose}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
