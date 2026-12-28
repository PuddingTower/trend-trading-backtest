/**
 * Typed TypeScript Gateway for Institutional Quantitative Analytics (web/engine/analytics/institutionalAnalytics.ts)
 * =================================================================================================================
 * Re-exports all 7 institutional quantitative modules + unified bundle + typed TPE Bayes optimizer wrapper
 * so Wave 2 UI workspaces can wire interactive charts with 100% strict TypeScript safety and zero bundle bloat.
 */

import {
  analyzeTradeMicrostructure as rawAnalyzeTradeMicrostructure,
  analyzeUnderwaterDrawdowns as rawAnalyzeUnderwaterDrawdowns,
  buildInstitutionalAnalyticsBundle as rawBuildInstitutionalAnalyticsBundle,
  combineStrategyPortfolios as rawCombineStrategyPortfolios,
  compute2DSensitivitySurface as rawCompute2DSensitivitySurface,
  computeCalendarReturnsMatrix as rawComputeCalendarReturnsMatrix,
  computeRollingAndRegimeAnalytics as rawComputeRollingAndRegimeAnalytics,
  runBlockBootstrapMonteCarlo as rawRunBlockBootstrapMonteCarlo,
  runWalkForwardAndSensitivitySurface as rawRunWalkForwardAndSensitivitySurface,
} from '../../../src/report/institutionalAnalytics.js';
import {
  normalizeSpace as rawNormalizeSpace,
  paretoFront as rawParetoFront,
  plateauRecommendation as rawPlateauRecommendation,
  tpeRunner as rawTpeRunner,
} from '../../../src/report/bayesOptimizer.js';
import type {
  BarLike,
  BlockBootstrapMonteCarloResult,
  CalendarReturnsMatrixResult,
  EquityCurvePointLike,
  InstitutionalAnalyticsBundle,
  PortfolioCombineMode,
  PortfolioCombinerResult,
  RollingAndRegimeResult,
  SensitivitySurfaceResult,
  StrategyEquityInput,
  TpeOptimizationSummary,
  TpeParamSpec,
  TpeSpaceInput,
  TradeMicrostructureResult,
  TradeRecordLike,
  UnderwaterDrawdownResult,
  WalkForwardAndSurfaceResult,
} from '../../types/analytics.ts';

export type * from '../../types/analytics.ts';

export function computeCalendarReturnsMatrix(args: {
  equityCurve: readonly EquityCurvePointLike[];
  benchmarkCurve?: readonly EquityCurvePointLike[] | readonly BarLike[] | null;
  periodsPerYear?: number;
}): CalendarReturnsMatrixResult {
  return rawComputeCalendarReturnsMatrix(args) as CalendarReturnsMatrixResult;
}

export function analyzeUnderwaterDrawdowns(args: {
  equityCurve: readonly EquityCurvePointLike[];
  topN?: number;
  periodsPerYear?: number;
}): UnderwaterDrawdownResult {
  return rawAnalyzeUnderwaterDrawdowns(args) as UnderwaterDrawdownResult;
}

export function analyzeTradeMicrostructure(args: {
  trades: readonly TradeRecordLike[];
  bars?: readonly BarLike[];
  capital?: number;
  riskPerTrade?: number | null;
  rBucketWidth?: number;
}): TradeMicrostructureResult {
  return rawAnalyzeTradeMicrostructure(args) as TradeMicrostructureResult;
}

export function computeRollingAndRegimeAnalytics(args: {
  equityCurve: readonly EquityCurvePointLike[];
  bars?: readonly BarLike[];
  trades?: readonly TradeRecordLike[];
  windows?: readonly number[];
  periodsPerYear?: number;
  trendMaLen?: number;
  trendSlopeLookback?: number;
  trendThreshold?: number;
}): RollingAndRegimeResult {
  return rawComputeRollingAndRegimeAnalytics(args) as RollingAndRegimeResult;
}

export function runBlockBootstrapMonteCarlo(args: {
  equityCurve?: readonly EquityCurvePointLike[] | null;
  returns?: readonly number[] | null;
  capital?: number | null;
  paths?: number;
  blockSize?: number;
  horizonBars?: number | null;
  seed?: number;
  ruinDrawdownPct?: number;
  samplePoints?: number;
}): BlockBootstrapMonteCarloResult {
  return rawRunBlockBootstrapMonteCarlo(args) as BlockBootstrapMonteCarloResult;
}

export function compute2DSensitivitySurface(
  rows: ReadonlyArray<{
    params: Record<string, unknown>;
    score?: number | null;
    metrics?: Record<string, unknown>;
  }>,
  opts?: { xDim?: string | null; yDim?: string | null; scoreKey?: string },
): SensitivitySurfaceResult {
  return rawCompute2DSensitivitySurface(rows, opts) as SensitivitySurfaceResult;
}

export function runWalkForwardAndSensitivitySurface(args: {
  bars: readonly BarLike[];
  spec: Record<string, unknown>;
  strategy: {
    id: string;
    name?: string;
    params?: Record<string, unknown>;
    signals: (bars: unknown[], params?: Record<string, unknown>) => unknown[];
  };
  baseParams?: Record<string, unknown>;
  grids: Record<string, unknown[]>;
  objective?: string;
  isLen?: number | null;
  oosLen?: number | null;
  stepLen?: number | null;
  embargoBars?: number | 'auto';
  engineOpts?: Record<string, unknown>;
  periodsPerYear?: number;
  xDim?: string | null;
  yDim?: string | null;
  validate?: ((params: Record<string, unknown>) => boolean) | null;
}): WalkForwardAndSurfaceResult {
  return rawRunWalkForwardAndSensitivitySurface(args) as WalkForwardAndSurfaceResult;
}

export function combineStrategyPortfolios(args: {
  strategies: readonly StrategyEquityInput[];
  mode?: PortfolioCombineMode;
  capital?: number;
  periodsPerYear?: number;
  maxWeight?: number;
}): PortfolioCombinerResult {
  return rawCombineStrategyPortfolios(args) as PortfolioCombinerResult;
}

export function buildInstitutionalAnalyticsBundle(args: {
  equityCurve: readonly EquityCurvePointLike[];
  trades?: readonly TradeRecordLike[];
  bars?: readonly BarLike[];
  benchmarkCurve?: readonly EquityCurvePointLike[] | readonly BarLike[] | null;
  capital?: number;
  periodsPerYear?: number;
  topDrawdowns?: number;
  rollingWindows?: readonly number[];
  mcPaths?: number;
  mcBlockSize?: number;
  mcSeed?: number;
}): InstitutionalAnalyticsBundle {
  return rawBuildInstitutionalAnalyticsBundle(args) as InstitutionalAnalyticsBundle;
}

/**
 * Clean typed TPE Bayes optimization helper: accepts either grid dictionary or array space,
 * guarantees non-throwing execution, and returns ranked trials + plateau recommendation.
 */
export function runTypedTpeOptimization(args: {
  bars: readonly BarLike[];
  spec: Record<string, unknown>;
  strategy: {
    id: string;
    params?: Record<string, unknown>;
    signals: (bars: unknown[], params?: Record<string, unknown>) => unknown[];
  };
  space: TpeSpaceInput;
  baseParams?: Record<string, unknown>;
  objective?: string;
  engineOpts?: Record<string, unknown>;
  periodsPerYear?: number;
  nTrials?: number;
  startup?: number;
  seed?: number;
  prune?: boolean;
}): TpeOptimizationSummary & {
  spaceNormalized: TpeParamSpec[];
  plateau: { recommended: unknown; byBestScore: unknown; note: string | null };
  pareto: { front: unknown[]; knee: unknown };
} {
  const spaceNormalized = rawNormalizeSpace(args.space) as TpeParamSpec[];
  const runner = rawTpeRunner({
    ...args,
    space: spaceNormalized,
  });
  const summary = runner.finish() as TpeOptimizationSummary;
  const fullOnly = summary.ranked.filter((t) => !t.pruned);
  const plateau = rawPlateauRecommendation(fullOnly, spaceNormalized) as {
    recommended: unknown;
    byBestScore: unknown;
    note: string | null;
  };
  const pareto = rawParetoFront(fullOnly, { keys: ['score'], minKeys: ['maxDDPct'] }) as {
    front: unknown[];
    knee: unknown;
  };
  return { ...summary, spaceNormalized, plateau, pareto };
}
