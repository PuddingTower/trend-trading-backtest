// Typed ambient module declarations for legacy ESM engines under src/.
// Keeps web/ strictly type-checked while avoiding TS 7 (tsgo) Windows
// non-ASCII path allowJs binary-detection false positives (TS1490).

declare module '*/src/analysis/pivots.js' {
  export function highLowPivots(bars: any[], opts?: Record<string, any>): any[];
}

declare module '*/src/analysis/supertrend.js' {
  export function supertrend(
    bars: any[],
    optsOrPeriod?: Record<string, any> | number,
    mult?: number
  ): any;
}

declare module '*/src/analysis/volumeProfile.js' {
  export function volumeProfile(
    bars: any[],
    opts?: Record<string, any>
  ): {
    bins: Array<{
      low: number;
      high: number;
      mid: number;
      vol: number;
      ratio: number;
      isPOC?: boolean;
      inVA?: boolean;
    }>;
    poc: any;
    vah: number;
    val: number;
    maxVol: number;
    [key: string]: any;
  } | null;
}

declare module '*/src/app/tradingEngine.js' {
  export class TradingEngine {
    id: string;
    spec: any;
    capital: number;
    cash: number;
    position: any;
    trades: any[];
    tradesHistory: any[];
    actionHistory: any[];
    pendingExit: any;
    orders: any[];
    conditionalOrders: any[];
    equityCurve: number[];
    constructor(opts?: Record<string, any>);
    useSpec(spec: any): void;
    reset(initialCapital?: number): void;
    setBarContext(bar: any, prevBarOrIdx?: any, prevClose?: any): void;
    equity(markPrice: number): number;
    getTotalEquity(markPrice: number): number;
    calcFloatingPnL(markPrice: number): number;
    unrealized(markPrice: number): number;
    marginState(markPrice: number): {
      used: number;
      maint: number;
      eq: number;
      ratio: number;
      riskRatio: number;
      freeCash: number;
      atRisk: boolean;
      liquidate: boolean;
      liqPrice: number;
      [key: string]: any;
    } | null;
    openLong(symbol: string, price: number, lots: number, date?: string, barIdx?: number, tag?: string): any;
    openShort(symbol: string, price: number, lots: number, date?: string, barIdx?: number, tag?: string): any;
    addToPosition(a?: any, b?: any, c?: any, d?: any, e?: any, f?: any): any;
    requestExit(price: number, date?: string, barIdx?: number, source?: string, reason?: string, lots?: number | null): any;
    resolvePendingExit(bar: any, barIdx?: number): any;
    liquidateAtOpen(bar: any, barIdx?: number, reason?: string): any;
    attachConditional(opts: Record<string, any>): any;
    evaluateConditional(bar: any, barIdx?: number): { closed?: any; deferred?: any; [key: string]: any };
    queueMarginExtreme(bar: any, barIdx?: number): any;
    placeConditionOrder(order: any): any;
    cancelOrder(id: string | number): void;
    undo(): any;
    getComprehensiveStatistics(a?: any, b?: any): Record<string, any>;
    stepBar(bar: any, barIdx: number, prevClose?: number): any;
    [key: string]: any;
  }
}

declare module '*/src/core/backtestEngine.js' {
  export class BacktestEngine {
    bars: any[];
    constructor(a: any, b?: any, c?: any);
    resetFast(): void;
    canRunColumnarFast(): boolean;
    runColumnar(col: any, typedSignals: any): any;
    run(
      signalFn: (ctx: { i: number; bar: any; bars: any[]; pos: any; equity: number }) => any,
      extra1?: any,
      extra2?: any
    ): {
      trades: any[];
      equity: Array<{ date: string; equity: number; drawdown?: number }>;
      equityCurve: any[];
      equityValues?: Float64Array | null;
      fastTradeStats?: {
        trades: number;
        wins: number;
        losses: number;
        grossWin: number;
        grossLoss: number;
        totalFees: number;
      };
      capital: number;
      finalEquity: number;
      initialCapital: number;
      liquidated?: boolean;
      liquidations?: any[];
      rejectedOrders?: any[];
      [key: string]: any;
    };
  }
}

declare module '*/src/data/csvIO.js' {
  export function parseCSV(text: string): {
    bars: any[];
    detectedSymbol: string | null;
    columnMap: Record<string, number>;
  };
  export function barsToCSV(bars: any[], meta?: Record<string, any>): string;
  export function tradesToCSV(trades: any[], market?: string): string;
  export function downloadText(filename: string, content: string, mime?: string): void;
  export const SAMPLE_CSV: string;
}

declare module '*/src/data/periods.js' {
  export function resolveBars(opts: {
    market: string;
    symbol: string;
    secid?: string | null;
    sinaSymbol?: string | null;
    period?: string;
    adjust?: string;
    forceOnline?: boolean;
    withSettlement?: boolean;
  }): Promise<{
    ok?: boolean;
    bars?: any[];
    source?: string;
    count?: number;
    name?: string;
    caveat?: string | null;
    error?: string;
    [key: string]: any;
  }>;
}

declare module '*/src/data/sources.js' {
  export function fetchBars(
    symbolOrReq: string | Record<string, any>,
    opts?: Record<string, any>
  ): Promise<{
    ok?: boolean;
    bars: any[];
    source: string;
    name?: string;
    market?: string;
    cached?: boolean;
    error?: string;
    [key: string]: any;
  }>;
  export function mightHaveLocalBackend(): boolean;
  export function backendHasOcr(): Promise<boolean>;
  export function resetLocalBackendProbe(): void;
  export function probeLocalApiAvailable(fetchImpl?: any, loc?: any): Promise<boolean>;
}

declare module '*/src/markets/instrumentSpec.js' {
  export const ASHARE_SPEC: any;
  export function resolveTradeSpec(
    symbol: string,
    override?: any
  ): {
    ok: boolean;
    market: 'ashare' | 'futures' | string;
    code: string;
    name: string;
    spec: any;
    parsed?: any;
    warning?: string;
    [key: string]: any;
  };
}

declare module '*/src/markets/marketRules.js' {
  export function roundTick(price: number, tick?: number): number;
  export function rulesFor(specOrMarket: any, symbol?: any): any;
  export function aShareCost(a: any, b: any, c: any, d?: any): number;
  export function futuresCost(a: any, b: any, c: any, d?: any): number;
}

declare module '*/src/markets/symbolMeta.js' {
  export function parseSymbol(raw: string): {
    ok: boolean;
    code: string;
    symbol?: string;
    market: string;
    secid?: string | null;
    sinaSymbol?: string | null;
    kind?: string;
    exchange?: string;
    name?: string;
    decimals?: number;
    [key: string]: any;
  };
}

declare module '*/src/replay/blind.js' {
  export function pickBlindSegment(pool: any[], opts?: Record<string, any>): any;
  export function blindBadge(
    session: any,
    idxOrRevealed?: any
  ): { symbolText: string; dateText: string; answer?: string; [key: string]: any };
  export function canReveal(session: any, currentIdx?: number): boolean;
}

declare module '*/src/replay/journal.js' {
  export const TAG_GROUPS: string[];
  export const DEFAULT_TAGS: Record<string, string[]>;
  export const CHECKLIST: Array<{ id: string; text: string }>;
  export function makeEntry(
    trade: any,
    opts?: { note?: string; tags?: Record<string, string[]>; symbol?: string; screenshot?: string | null }
  ): any;
  export function journalId(trade: any): string;
  export function saveEntry(entry: any): Promise<any>;
  export function listEntries(): Promise<any[]>;
  export function deleteEntry(id: string): Promise<void>;
  export function attachNotes(trades: any[], entries: any[]): any[];
  export function groupStats(
    trades: any[],
    dim: 'tag' | 'symbol' | 'direction' | 'month' | 'holding' | string
  ): Array<{
    key: string;
    n: number;
    pnl: number;
    winRate: number;
    avg: number;
    avgWin: number;
    avgLoss: number;
    payoff: number | null;
    avgHolding: number;
    wins: number;
    losses: number;
  }>;
  export function reconcile(
    trades: any[],
    dims?: string[]
  ): {
    ok: boolean;
    total: number;
    rows: Array<{ dim: string; sum: number; diff: number; pass: boolean; groups: number }>;
    tagSum: number;
    tagMultiCounted: boolean;
    trades: number;
  };
  export function saveChecklist(state: Record<string, boolean>): Promise<any>;
  export function loadChecklist(): Promise<Record<string, boolean> | null>;
}

declare module '*/src/report/metrics.js' {
  export function computeMetrics(
    tradesOrResult: any,
    equityCurve?: any,
    initialCapital?: any,
    extra?: any
  ): {
    totalReturn: number;
    cagr: number;
    maxDrawdown: number;
    sharpe: number;
    sortino: number;
    calmar: number;
    winRate: number;
    profitFactor: number;
    expectancy: number;
    trades: number;
    finalEquity: number;
    [key: string]: any;
  };
}

declare module '*/src/report/monteCarlo.js' {
  export function simulatePaths(
    trades: any[],
    opts?: Record<string, any>,
    extra?: any
  ): any;
}

declare module '*/src/report/optimizer.js' {
  export const OBJECTIVES: Record<
    string,
    { label?: string; get: (metrics: any) => number; [key: string]: any }
  >;
  export function gridPlans(
    baseParams: Record<string, any>,
    grids: Record<string, any[]>,
    opts?: Record<string, any>
  ): Array<Record<string, any>>;
  export function gridRunner(opts: any): { step: (batch?: number) => boolean; finish: () => any[] };
}

declare module '*/src/report/optimizeStrategy.js' {
  export function resolveOptimizerStrategy(strategyOrOpts: any, custom?: any): any;
}

declare module '*/src/strategy/indicators.js' {
  export function sma(values: number[], period: number): Array<number | null>;
  export function ema(values: number[], period: number): Array<number | null>;
  export function atr(bars: any[], period?: number): Array<number | null>;
  export function priorExtreme(bars: any[], period: number, field?: 'high' | 'low'): Array<number | null>;
}

declare module '*/src/strategy/library.js' {
  export const STRATEGIES: Array<{
    id: string;
    name: string;
    params: Record<string, any>;
    signals: (bars: any[], params?: Record<string, any>) => any[];
    [key: string]: any;
  }>;
  export const maCross: any;
  export const donchianBreak: any;
  export function getStrategy(idOrObj: any): any;
  export function trendTemplate(bars: any[], idx?: number): {
    pass: boolean;
    passedCount?: number;
    checks?: Array<{ label: string; pass: boolean; detail?: string }>;
    [key: string]: any;
  };
}

declare module '*/src/validation/cscv.js' {
  export function cscvPbo(
    matrix: Array<Float32Array | Float64Array | number[]>,
    optsOrPartitions?: Record<string, any> | number
  ): { pbo: number; logits?: number[]; degraded?: number; combinations?: number; [key: string]: any };
}

declare module '*/src/validation/leakProbe.js' {
  export function signalPrefixProbe(
    a: any,
    b: any,
    c?: any,
    d?: any
  ): { ok: boolean; clean?: boolean; leaks: any[]; checked: number; note: string; [key: string]: any };
  export function futureInvarianceProbe(
    a: any,
    b?: any,
    c?: any
  ): { ok: boolean; clean?: boolean; note: string; detail?: string; [key: string]: any };
  export function rewriteBarsAfter(bars: any[], a: any, b?: any): any[];
}

declare module '*/src/validation/trialJournal.js' {
  export function paramKey(strategyId: string, params: Record<string, any>, opts?: { digits?: number }): string;
  export function exactKey(strategyId: string, params: Record<string, any>): string;
  export function createJournal(entries?: any[]): {
    entries: () => any[];
    readonly size: number;
    record: (entry: Record<string, any>) => { entry: any; added: boolean };
    recordMany: (runs: any[], ctx?: Record<string, any>) => number;
    counts: (opts?: { digits?: number }) => { raw: number; effective: number; byStrategy: any[]; byData: any[] };
    nFor: (filter: { strategy?: string; dataHash?: string }) => { raw: number; effective: number };
    toJSON: () => any[];
    toJSONString: () => string;
    clear: () => any;
  };
}

declare module '*/src/validation/statTests.js' {
  export function deflatedSharpe(
    trials: Array<{ sr: number; skew?: number; kurt?: number; T?: number }>,
    opts?: { nTrials?: number | null }
  ): { dsr: number; sr0Star: number; bestSr: number; nTrials: number; effectiveTrials: number; [key: string]: any } | null;
  export function minBacktestLength(args: { sr: number; skew?: number; kurt?: number; alpha?: number }): number | null;
  export function psr(args: { sr: number; T: number; skew?: number; kurt?: number; srStar?: number }): number | null;
}

declare module '*/src/report/riskMetrics.js' {
  export function fullRiskReport(equityCurve: any[], opts?: Record<string, any>): Record<string, any>;
  export function varSuite(returns: number[], opts?: Record<string, any>): Record<string, any>;
  export function marginRisk(equityCurve: any[], opts?: Record<string, any>): Record<string, any>;
}

declare module '*/src/report/stressTest.js' {
  export const CRISIS_SCENARIOS: any[];
  export function runStressSuite(args: Record<string, any>): {
    results: Array<Record<string, any>>;
    summary: Record<string, any>;
  };
}

declare module '*/src/report/bayesOptimizer.js' {
  export function normalizeSpace(space: any): any[];
  export function sampleParam(p: any, rng: () => number): any;
  export function sampleSpace(space: any, rng: () => number): Record<string, any>;
  export function tpeSuggest(args: Record<string, any>): Record<string, any>;
  export function rankTpe(trials: any[], obj?: any): {
    ranked: any[];
    trials: any[];
    best: any;
    pruned: number;
    evaluated: number;
    savings: number;
  };
  export function plateauRecommendation(ranked: any[], space: any, opts?: { k?: number }): Record<string, any>;
  export function paretoFront(ranked: any[], opts?: { keys?: string[]; minKeys?: string[] }): {
    front: any[];
    knee: any;
    note?: string;
  };
  export function tpeRunner(args: Record<string, any>): {
    total: number;
    space: any[];
    step: (chunk?: number) => any[];
    finish: () => { ranked: any[]; trials: any[]; best: any; pruned: number; evaluated: number; savings: number; [key: string]: any };
    rank: () => any;
    [key: string]: any;
  };
}

declare module '*/src/report/institutionalAnalytics.js' {
  export function computeCalendarReturnsMatrix(args?: Record<string, any>): any;
  export function analyzeUnderwaterDrawdowns(args?: Record<string, any>): any;
  export function analyzeTradeMicrostructure(args?: Record<string, any>): any;
  export function computeRollingAndRegimeAnalytics(args?: Record<string, any>): any;
  export function runBlockBootstrapMonteCarlo(args?: Record<string, any>): any;
  export function compute2DSensitivitySurface(rows: readonly any[], opts?: Record<string, any>): any;
  export function runWalkForwardAndSensitivitySurface(args?: Record<string, any>): any;
  export function combineStrategyPortfolios(args?: Record<string, any>): any;
  export function buildInstitutionalAnalyticsBundle(args?: Record<string, any>): any;
}

declare module '*/src/report/styleExposure.js' {
  export function styleExposure(args: {
    strategyReturns: number[];
    factorReturns: { dates: string[]; factors: Record<string, number[]> };
    factorNames?: string[];
  }): {
    usable: boolean;
    exposures?: Array<{ factor: string; label: string; beta: number; tStat: number | null; interpretation: string | null }>;
    [key: string]: any;
  };
}
