import type { VNode } from 'preact';

export function App(): VNode {
  return (
    <div class="v2-scaffold-shell">
      <aside class="v2-rail-stub" aria-label="主导航">
        <div class="v2-rail-dot" title="烛台簿 Candle Ledger v2.0">
          CL
        </div>
      </aside>
      <main class="v2-surface-stage">
        <h1 class="v2-stage-title">烛台簿 · Candle Ledger v2.0（Stripe Light Cockpit）</h1>
        <p class="v2-stage-sub">
          Phase 0 工程基座就绪：Vite + TypeScript + Preact 静态产物构建、零运行时 Tailwind JIT、轻量化行业分片数据通道。
        </p>
        <div class="v2-badge-row tabular-nums">
          <span class="v2-badge v2-badge-up">▲ A股红涨绿跌</span>
          <span class="v2-badge v2-badge-down">▼ 期货独立核算</span>
          <span class="v2-badge">Stripe Light · 56px Rail</span>
        </div>
      </main>
    </div>
  );
}
