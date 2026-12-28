import { KpiMetricCell, SectionHeader, StatusStamp } from '../../components/InstitutionalPrimitives.tsx';
import { computeRiskAndStressSnapshot, type RiskStressArgs } from './riskStressUtils.ts';

export { computeRiskAndStressSnapshot, type RiskStressArgs };

function readVarPct(varBlock: unknown): string {
  const b = (varBlock || {}) as Record<string, Record<string, unknown>>;
  const raw = b.historical?.var ?? b.parametric?.var;
  return typeof raw === 'number' && Number.isFinite(raw) ? `${(raw * 100).toFixed(2)}%` : '--';
}

function readCvarPct(varBlock: unknown): string {
  const b = (varBlock || {}) as Record<string, Record<string, unknown>>;
  const raw = b.historical?.cvar ?? b.parametric?.cvar;
  return typeof raw === 'number' && Number.isFinite(raw) ? `${(raw * 100).toFixed(2)}%` : '--';
}

export function RiskStressDrawerTab(props: RiskStressArgs) {
  const snap = computeRiskAndStressSnapshot(props);
  return (
    <div class="an-panel">
      <SectionHeader
        index="STRESS"
        title="尾部风险 (VaR / CVaR) 与中国市场 9 大历史黑天鹅压力测试"
        right={
          <div class="ws-wrap">
            {snap.boardLockCloseTotal > 0 && (
              <StatusStamp kind="warn" label={`跌停锁仓 ${snap.boardLockCloseTotal} 次`} />
            )}
            {snap.styleWarning && <StatusStamp kind="warn" label={snap.styleWarning} />}
          </div>
        }
      />
      <div class="an-kpi-strip">
        <KpiMetricCell label="95% 历史 VAR" value={readVarPct(snap.risk.var95)} />
        <KpiMetricCell label="95% 尾部 CVAR" value={readCvarPct(snap.risk.var95)} tone="warn" />
        <KpiMetricCell label="99% 历史 VAR" value={readVarPct(snap.risk.var99)} tone="veto" />
        <KpiMetricCell label="10日 99% VAR" value={readVarPct(snap.risk.var10d99)} tone="veto" />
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
              <tr><td colSpan={4} class="ws-muted">当前样本区间未覆盖 9 大历史黑天鹅时间窗</td></tr>
            ) : (
              snap.stressScenarios.map((s) => (
                <tr key={s.id}>
                  <td>{s.name}</td>
                  <td class={`tabular-nums mono ${(s.retPct ?? 0) >= 0 ? 'tone-up' : 'tone-down'}`}>
                    {s.retPct === null ? '--' : `${s.retPct >= 0 ? '+' : ''}${s.retPct.toFixed(2)}%`}
                  </td>
                  <td class="tabular-nums mono tone-down">
                    {s.maxDDPct === null ? '--' : `-${s.maxDDPct.toFixed(2)}%`}
                  </td>
                  <td class="tabular-nums mono">{s.boardLockClose}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
