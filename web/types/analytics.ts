/**
 * Institutional Quantitative Analytics TypeScript Contracts (web/types/analytics.ts)
 * Clean, strict types for Wave 2 UI engineers wiring all 7 institutional modules into charts & tables.
 */

export interface EquityCurvePointLike {
  idx?: number;
  date: string;
  equity: number;
  cash?: number;
  margin?: number;
  inPosition?: boolean;
}

export interface TradeRecordLike {
  id?: number | string;
  symbol?: string;
  dir?: 'long' | 'short' | string;
  direction?: 'long' | 'short' | string;
  entryIdx?: number;
  entryIndex?: number;
  exitIdx?: number;
  exitIndex?: number;
  entryDate?: string;
  entryTime?: string;
  exitDate?: string;
  exitTime?: string;
  entryPrice?: number;
  exitPrice?: number;
  lots?: number;
  netPnL: number;
  fee?: number;
  holdingBars?: number;
  initialRisk?: number;
  exitReason?: string;
}

export interface BarLike {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

/* ---------- 1. Calendar Monthly & Annual Returns Matrix ---------- */

export interface CalendarMonthExtreme {
  year: string;
  month: number; // 1..12
  value: number;
}

export interface CalendarYearRow {
  year: string;
  months: Array<number | null>; // length 12 (Jan..Dec)
  benchMonths: Array<number | null>;
  excessMonths: Array<number | null>;
  quarters: Array<number | null>; // length 4 (Q1..Q4)
  ytd: number | null;
  benchYtd: number | null;
  alpha: number | null;
  winMonths: number;
  totalMonths: number;
  winMonthRate: number;
  bestMonth: number | null;
  worstMonth: number | null;
}

export interface CalendarReturnsSummary {
  totalMonths: number;
  winMonths: number;
  loseMonths: number;
  flatMonths: number;
  winMonthRate: number;
  bestMonth: CalendarMonthExtreme | null;
  worstMonth: CalendarMonthExtreme | null;
  avgMonthlyReturn: number | null;
  avgPositiveMonth: number | null;
  avgNegativeMonth: number | null;
  monthlyVolatility: number | null;
  cagr: number | null;
  benchmarkCagr: number | null;
  totalAlpha: number | null;
  annualizedAlpha: number | null;
}

export interface CalendarReturnsMatrixResult {
  usable: boolean;
  months: string[];
  years: string[];
  rows: CalendarYearRow[];
  hasBenchmark: boolean;
  summary: CalendarReturnsSummary;
  note: string | null;
}

/* ---------- 2. Underwater Drawdown & Top-N Episode Analyzer ---------- */

export interface UnderwaterPoint {
  idx: number;
  date: string;
  equity: number;
  peak: number;
  drawdownPct: number; // <= 0
  drawdownAmount: number; // >= 0
  underwaterBars: number;
}

export interface DrawdownEpisode {
  rank: number;
  peakIdx: number;
  peakDate: string;
  peakEquity: number;
  troughIdx: number;
  troughDate: string;
  troughEquity: number;
  recoveryIdx: number | null;
  recoveryDate: string | null;
  recovered: boolean;
  depthPct: number; // positive magnitude e.g. 0.185 = 18.5%
  drawdownPct: number; // negative e.g. -0.185
  depthAmount: number;
  peakToTroughBars: number;
  troughToRecoveryBars: number | null;
  durationBars: number;
  recoveryBars: number | null;
}

export interface UnderwaterDrawdownSummary {
  maxDrawdownPct: number;
  maxDrawdownAmount: number;
  avgDrawdownPct: number;
  ulcerIndex: number;
  painIndex: number;
  longestUnderwaterBars: number;
  timeUnderWaterRatio: number;
  currentDrawdownPct: number;
  currentUnderwaterBars: number;
  episodeCount: number;
  recoveredCount: number;
  unrecoveredCount: number;
}

export interface UnderwaterDrawdownResult {
  usable: boolean;
  series: UnderwaterPoint[];
  episodes: DrawdownEpisode[];
  topEpisodes: DrawdownEpisode[];
  summary: UnderwaterDrawdownSummary;
  note: string | null;
}

/* ---------- 3. Trade Microstructure MAE / MFE & R-Multiple Engine ---------- */

export interface TradeMicrostructureItem {
  id: number | string;
  symbol: string;
  dir: 'long' | 'short';
  entryIdx: number | null;
  exitIdx: number | null;
  entryDate: string;
  exitDate: string;
  entryPrice: number;
  exitPrice: number;
  lots: number;
  netPnL: number;
  returnPct: number;
  holdingBars: number;
  maePct: number;
  mfePct: number;
  etdPct: number;
  maePrice: number;
  mfePrice: number;
  entryEfficiency: number;
  exitEfficiency: number;
  totalEfficiency: number;
  rMultiple: number;
  exitReason: string;
}

export interface RHistogramBucket {
  label: string;
  minR: number | null;
  maxR: number | null;
  count: number;
  pct: number;
  avgPnL: number;
}

export interface TradeMicrostructureSummary {
  totalTrades: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
  netPnL: number;
  grossWin: number;
  grossLoss: number;
  avgWin: number;
  avgLoss: number;
  expectancy: number;
  expectancyR: number;
  sqn: number | null;
  profitFactor: number | null;
  profitFactorFinite: number;
  payoffRatio: number | null;
  kellyFraction: number;
  halfKellyFraction: number;
  maxConsecutiveWins: number;
  maxConsecutiveLosses: number;
  avgMaePct: number;
  avgMfePct: number;
  medianMaePct: number;
  medianMfePct: number;
  avgEtdPct: number;
  edgeRatio: number | null;
  avgEntryEfficiency: number;
  avgExitEfficiency: number;
  avgHoldingBars: number;
  avgWinHoldingBars: number;
  avgLossHoldingBars: number;
  holdingPnLCorrelation: number | null;
}

export interface TradeMicrostructureResult {
  usable: boolean;
  rBasis: 'stop' | 'fixedRisk' | 'avgLoss' | 'capital1pct' | 'none';
  riskUnit: number;
  trades: TradeMicrostructureItem[];
  rHistogram: RHistogramBucket[];
  summary: TradeMicrostructureSummary;
  note: string | null;
}

/* ---------- 4. Rolling Analytics & Market Regime Attribution ---------- */

export interface RollingMetricPoint {
  idx: number;
  date: string;
  sharpe: number;
  sortino: number;
  annualizedVol: number;
  rollingReturn: number;
  winRate: number;
  tradeWinRate: number | null;
}

export interface DirectionAttributionStats {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  netPnL: number;
  grossWin: number;
  grossLoss: number;
  avgPnL: number;
  profitFactor: number | null;
  payoffRatio: number | null;
  avgHoldingBars: number;
  pnlShare: number;
}

export type MarketRegimeKind = 'bull' | 'bear' | 'sideways';

export interface RegimeAttributionRow {
  regime: MarketRegimeKind;
  label: string;
  bars: number;
  barShare: number;
  totalReturn: number;
  annualizedReturn: number | null;
  annualizedVol: number;
  sharpe: number;
  winBarRate: number;
  trades: number;
  tradeWinRate: number;
  tradePnL: number;
}

export interface RollingAndRegimeResult {
  usable: boolean;
  windows: number[];
  rolling: Record<number, RollingMetricPoint[]>;
  longShort: {
    long: DirectionAttributionStats;
    short: DirectionAttributionStats;
  };
  regimes: RegimeAttributionRow[];
  regimeSeries: Array<{ idx: number; date: string; regime: MarketRegimeKind }>;
  note: string | null;
}

/* ---------- 5. Deterministic Block-Bootstrap Monte Carlo Cone ---------- */

export interface MonteCarloConeBands {
  steps: number[];
  dates: string[];
  p5: number[];
  p25: number[];
  p50: number[];
  p75: number[];
  p95: number[];
  actual: number[];
}

export interface MonteCarloHistogramBin {
  label: string;
  minRet: number;
  maxRet: number;
  count: number;
  pct: number;
}

export interface BlockBootstrapMonteCarloResult {
  usable: boolean;
  seed: number;
  paths: number;
  blockSize: number;
  horizonBars: number;
  capital: number;
  ruinDrawdownPct: number;
  cone: MonteCarloConeBands;
  probOfProfit: number;
  riskOfRuin: number;
  p5MaxDrawdown: number;
  p25MaxDrawdown: number;
  p50MaxDrawdown: number;
  p75MaxDrawdown: number;
  p95MaxDrawdown: number;
  p99MaxDrawdown: number;
  terminalReturn: {
    p5: number;
    p25: number;
    p50: number;
    p75: number;
    p95: number;
    mean: number;
    min: number;
    max: number;
    actual: number;
  };
  terminalEquity: {
    p5: number;
    p25: number;
    p50: number;
    p75: number;
    p95: number;
    mean: number;
    actual: number;
  };
  terminalHistogram: MonteCarloHistogramBin[];
  note: string | null;
}

/* ---------- 6. Walk-Forward OOS & 2D Parameter Sensitivity Surface ---------- */

export interface SensitivitySurfaceCell {
  xIdx: number;
  yIdx: number;
  x: unknown;
  y: unknown;
  score: number | null;
  sharpe: number | null;
  totalReturn: number | null;
  maxDDPct: number | null;
  trades: number;
  params: Record<string, unknown> | null;
  count: number;
  isBest: boolean;
  inPlateau: boolean;
}

export interface SensitivitySurfaceResult {
  usable: boolean;
  xDim: string | null;
  yDim: string | null;
  xValues: unknown[];
  yValues: unknown[];
  matrix: SensitivitySurfaceCell[][];
  bestCell: SensitivitySurfaceCell | null;
  minScore: number | null;
  maxScore: number | null;
  plateauRatio: number | null;
  stabilityScore: number;
  stabilityVerdict: 'plateau' | 'cliff' | 'flat' | 'insufficient';
  emptyCells: number;
  sweptDims: string[];
  note: string | null;
}

export interface WalkForwardWindowSummary {
  index: number;
  isDateFrom: string;
  isDateTo: string;
  oosDateFrom: string;
  oosDateTo: string;
  embargoBars: number;
  bestParams: Record<string, unknown>;
  isScore: number | null;
  oosScore: number | null;
  isReturn: number | null;
  oosReturn: number | null;
  oosMaxDDPct: number | null;
  oosTrades: number;
  oosEndEquity: number | null;
}

export interface WalkForwardAndSurfaceResult {
  usable: boolean;
  objective?: string;
  walkForward: {
    usable: boolean;
    windows: WalkForwardWindowSummary[];
    combinedEquity: EquityCurvePointLike[];
    drift: Record<string, { changes: number; rate: number }>;
    summary: Record<string, unknown> | null;
    error: string | null;
  } | null;
  surface: SensitivitySurfaceResult;
  wfe: number | null;
  positiveOosRatio: number;
  paramStabilityScore: number;
  note: string | null;
}

/* ---------- 7. Multi-Strategy Portfolio Combiner & Correlation Matrix ---------- */

export type PortfolioCombineMode = 'equal' | 'inverseVol' | 'erc' | 'hrp';

export interface StrategyEquityInput {
  id: string;
  name: string;
  equityCurve?: readonly EquityCurvePointLike[];
  returns?: readonly number[];
  dates?: readonly string[];
  capital?: number;
}

export interface PortfolioMetricsSummary {
  totalReturn: number;
  annualReturn: number | null;
  annualizedVol: number;
  sharpe: number | null;
  sortino: number | null;
  calmar: number | null;
  maxDDPct: number;
  finalEquity: number;
}

export interface PortfolioConstituentSummary {
  id: string;
  name: string;
  weight: number;
  annualizedVol: number;
  sharpe: number | null;
  totalReturn: number;
  maxDDPct: number;
  riskContributionPct: number;
  normalizedEquity: number[];
}

export interface CombinedPortfolioEquityPoint {
  idx: number;
  date: string;
  equity: number;
  normalized: number;
}

export interface PortfolioCombinerResult {
  usable: boolean;
  mode: PortfolioCombineMode;
  capital: number;
  dates: string[];
  combinedEquity: CombinedPortfolioEquityPoint[];
  equalWeightEquity: CombinedPortfolioEquityPoint[];
  constituents: PortfolioConstituentSummary[];
  correlation: {
    ids: string[];
    labels: string[];
    matrix: Array<Array<number | null>>;
    avgCorrelation: number | null;
    minOffDiag: number | null;
    maxOffDiag: number | null;
  };
  portfolioMetrics: PortfolioMetricsSummary | null;
  equalWeightMetrics: PortfolioMetricsSummary | null;
  diversificationRatio: number | null;
  avgConstituentSharpe: number | null;
  weightedConstituentSharpe: number | null;
  bestConstituentSharpe: number | null;
  sharpeUplift: number | null;
  sharpeUpliftVsBest: number | null;
  volReductionPct: number | null;
  maxDDReductionPct: number | null;
  note: string | null;
}

/* ---------- 8. Unified Bundle ---------- */

export interface InstitutionalAnalyticsBundle {
  calendar: CalendarReturnsMatrixResult;
  underwater: UnderwaterDrawdownResult;
  microstructure: TradeMicrostructureResult;
  rollingRegime: RollingAndRegimeResult;
  monteCarlo: BlockBootstrapMonteCarloResult;
}

/* ---------- 9. Typed TPE Bayes Optimizer Contract ---------- */

export type TpeParamSpec =
  | { name: string; type: 'choice'; options: unknown[] }
  | { name: string; type: 'int' | 'float'; lo: number; hi: number; log?: boolean };

export type TpeSpaceInput =
  | readonly TpeParamSpec[]
  | Record<string, { type?: 'choice' | 'int' | 'float'; options?: unknown[]; values?: unknown[]; lo?: number; hi?: number; min?: number; max?: number; log?: boolean }>;

export interface TpeTrialResult {
  params: Record<string, unknown>;
  score: number;
  metrics: Record<string, unknown> | null;
  trades: number;
  pruned: boolean;
  trial: number;
  rank?: number;
}

export interface TpeOptimizationSummary {
  ranked: TpeTrialResult[];
  trials: TpeTrialResult[];
  best: TpeTrialResult | null;
  pruned: number;
  evaluated: number;
  savings: number;
}
