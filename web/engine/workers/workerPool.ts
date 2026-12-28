/**
 * 多核 Web Worker / Node worker_threads 调度池 (web/engine/workers/workerPool.ts)
 *
 * 特性：
 *   1. 自动按 navigator.hardwareConcurrency / os.cpus().length 建立常驻多核线程池；
 *   2. 使用 packColumnarSlab + Transferable ArrayBuffer 将 K 线列式内存零拷贝分发至各核；
 *   3. 完整支持网格参数寻优 (optimizeGrid)、90 行业批扫 (scanSectors) 与蒙特卡洛模拟 (runMonteCarlo)。
 */

import { gridPlans } from '../../../src/report/optimizer.js';
import {
  barsToColumnar,
  packColumnarSlab,
  packInputToSlab,
  type BarRecord,
  type ColumnarBars,
} from '../bridge/columnarBars.ts';
import {
  executeWorkerTask,
  type GridShardRowResult,
  type SectorScanRowResult,
  type SlimBacktestMetrics,
  type WorkerRequestMessage,
  type WorkerResponseMessage,
} from './backtestWorker.ts';

interface WorkerAdapter {
  postMessage(msg: WorkerRequestMessage, transfer?: ArrayBuffer[]): void;
  terminate(): Promise<void> | void;
  ref?: () => void;
  unref?: () => void;
  registeredDatasets: Set<string>;
}

interface PendingCall {
  resolve: (msg: WorkerResponseMessage) => void;
  reject: (err: Error) => void;
  workerIdx: number;
}

export interface RankedOptimizationRow {
  rank: number;
  percentile: number;
  params: Record<string, unknown>;
  score: number;
  metrics: SlimBacktestMetrics;
  dailyReturns?: Float32Array;
}

export interface OptimizeGridRequest {
  bars: readonly BarRecord[] | ColumnarBars;
  spec: Record<string, unknown>;
  strategyId: string;
  ruleDoc?: unknown;
  baseParams?: Record<string, unknown>;
  grids: Record<string, unknown[]>;
  objective?: string;
  engineOpts?: Record<string, unknown>;
  periodsPerYear?: number;
  useMarketRules?: boolean;
  captureReturnsForCscv?: boolean;
  validate?: (params: Record<string, unknown>) => boolean;
  onProgress?: (done: number, total: number) => void;
}

export interface OptimizeGridResponse {
  total: number;
  workersUsed: number;
  elapsedMs: number;
  rows: RankedOptimizationRow[];
  best: Record<string, unknown> | null;
  cacheHits: number;
  cacheMisses: number;
}

function isColumnarBars(v: readonly BarRecord[] | ColumnarBars): v is ColumnarBars {
  return Boolean(v && typeof (v as ColumnarBars).datasetId === 'string' && (v as ColumnarBars).close instanceof Float64Array);
}

function detectDefaultConcurrency(): number {
  if (typeof navigator !== 'undefined' && Number.isFinite(navigator.hardwareConcurrency)) {
    return Math.max(2, Math.min(12, navigator.hardwareConcurrency));
  }
  return 8;
}

export class BacktestWorkerPool {
  private workers: WorkerAdapter[] = [];
  private initPromise: Promise<void> | null = null;
  private nextMsgId = 1;
  private pending = new Map<number, PendingCall>();
  private readonly desiredWorkers?: number;
  private inlineFallback = false;

  constructor(maxWorkers?: number) {
    this.desiredWorkers = maxWorkers;
  }

  get size(): number {
    return this.workers.length || 1;
  }

  async warmup(): Promise<number> {
    await this.ensureInitialized();
    if (!this.inlineFallback && this.workers.length > 0) {
      await Promise.all(
        this.workers.map((_, idx) =>
          this.callWorker(idx, { id: this.nextMsgId++, type: 'ping', jitWarmup: true }),
        ),
      );
    }
    return this.size;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.spawnWorkers();
    return this.initPromise;
  }

  private syncWorkerRefs(): void {
    const hasPending = this.pending.size > 0;
    for (const w of this.workers) {
      if (hasPending) w.ref?.();
      else w.unref?.();
    }
  }

  private handleWorkerMessage(msg: WorkerResponseMessage): void {
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    this.syncWorkerRefs();
    if (!msg.ok) {
      waiter.reject(new Error(msg.error));
      return;
    }
    waiter.resolve(msg);
  }

  private handleWorkerError(err: unknown, workerIdx?: number): void {
    const error = err instanceof Error ? err : new Error(String(err));
    for (const [id, p] of this.pending) {
      if (workerIdx === undefined || p.workerIdx === workerIdx) {
        p.reject(error);
        this.pending.delete(id);
      }
    }
    this.syncWorkerRefs();
  }

  private async spawnWorkers(): Promise<void> {
    // Browser Web Worker path
    if (typeof window !== 'undefined' && typeof Worker !== 'undefined') {
      const count = this.desiredWorkers ?? detectDefaultConcurrency();
      try {
        for (let i = 0; i < count; i++) {
          const wIdx = i;
          const w = new Worker(new URL('./backtestWorker.ts', import.meta.url), { type: 'module' });
          w.onmessage = (e: MessageEvent<WorkerResponseMessage>) => this.handleWorkerMessage(e.data);
          w.onerror = (e) => this.handleWorkerError(e.message || 'Web Worker error', wIdx);
          this.workers.push({
            postMessage: (msg, transfer = []) => w.postMessage(msg, transfer),
            terminate: () => w.terminate(),
            registeredDatasets: new Set<string>(),
          });
        }
        return;
      } catch {
        this.workers = [];
        this.inlineFallback = true;
        return;
      }
    }

    // Node.js worker_threads path
    if (typeof process !== 'undefined' && Boolean(process.versions?.node)) {
      try {
        const osSpec = 'node:' + 'os';
        const wtSpec = 'node:' + 'worker_threads';
        const [osMod, wtMod] = await Promise.all([
          import(/* @vite-ignore */ osSpec),
          import(/* @vite-ignore */ wtSpec),
        ]);
        const cpuCount = Array.isArray(osMod.cpus?.()) ? osMod.cpus().length : 8;
        // Prefer 8 P-cores on hybrid / high-core-count CPUs to avoid E-core stragglers & IPC contention
        const defaultCount = cpuCount >= 16 ? 8 : Math.max(2, Math.min(8, cpuCount));
        const count = this.desiredWorkers ?? defaultCount;
        // Obfuscate specifier dynamically so Vite does not emit a raw .ts asset into dist/assets/
        const workerRel = './backtestWorker' + '.ts';
        const workerUrl = new URL(workerRel, import.meta.url);
        const NodeWorker = wtMod.Worker;

        const readyChecks: Array<Promise<void>> = [];
        for (let i = 0; i < count; i++) {
          const wIdx = i;
          const nw = new NodeWorker(workerUrl);
          nw.on('message', (data: WorkerResponseMessage) => this.handleWorkerMessage(data));
          nw.on('error', (err: Error) => this.handleWorkerError(err, wIdx));
          readyChecks.push(
            new Promise<void>((resolve, reject) => {
              nw.once('online', () => resolve());
              nw.once('error', (e: Error) => reject(e));
            }),
          );
          this.workers.push({
            postMessage: (msg, transfer = []) => nw.postMessage(msg, transfer),
            terminate: () => nw.terminate(),
            ref: () => {
              if (typeof nw.ref === 'function') nw.ref();
            },
            unref: () => {
              if (typeof nw.unref === 'function') nw.unref();
            },
            registeredDatasets: new Set<string>(),
          });
        }
        await Promise.all(readyChecks);
        this.syncWorkerRefs();
        return;
      } catch {
        for (const w of this.workers) {
          await w.terminate();
        }
        this.workers = [];
        this.inlineFallback = true;
        return;
      }
    }

    this.inlineFallback = true;
  }

  private callWorker(
    workerIdx: number,
    msg: WorkerRequestMessage,
    transfer: ArrayBuffer[] = [],
  ): Promise<WorkerResponseMessage> {
    if (this.inlineFallback || this.workers.length === 0) {
      const { response } = executeWorkerTask(msg);
      if (!response.ok) return Promise.reject(new Error(response.error));
      return Promise.resolve(response);
    }

    const targetIdx = workerIdx % this.workers.length;
    const worker = this.workers[targetIdx];
    return new Promise<WorkerResponseMessage>((resolve, reject) => {
      this.pending.set(msg.id, { resolve, reject, workerIdx: targetIdx });
      this.syncWorkerRefs();
      worker.postMessage(msg, transfer);
    });
  }

  async optimizeGrid(req: OptimizeGridRequest): Promise<OptimizeGridResponse> {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    await this.ensureInitialized();

    const hasCustomValidate = typeof req.validate === 'function';
    let precomputedPlans: Array<Record<string, unknown>> | null = null;
    let total = 1;
    if (hasCustomValidate) {
      precomputedPlans = gridPlans(req.baseParams || {}, req.grids, {
        validate: req.validate ?? null,
      }) as Array<Record<string, unknown>>;
      total = precomputedPlans.length;
    } else {
      const keys = Object.keys(req.grids || {});
      for (let i = 0; i < keys.length; i++) {
        const arr = req.grids[keys[i]];
        total *= Array.isArray(arr) ? arr.length : 1;
      }
    }

    if (total === 0) {
      return {
        total: 0,
        workersUsed: 0,
        elapsedMs: 0,
        rows: [],
        best: null,
        cacheHits: 0,
        cacheMisses: 0,
      };
    }

    const datasetIdHint = isColumnarBars(req.bars) ? req.bars.datasetId : null;
    const sharedPacked = packInputToSlab(req.bars, true, true);
    const activeDatasetId = datasetIdHint || sharedPacked.datasetId;

    const poolSize = this.inlineFallback ? 1 : Math.min(this.workers.length, Math.max(1, Math.ceil(total / 8)));
    const shardSize = Math.ceil(total / poolSize);
    const tasks: Array<Promise<WorkerResponseMessage>> = [];
    let completed = 0;

    for (let w = 0; w < poolSize; w++) {
      const start = w * shardSize;
      if (start >= total) break;
      const end = Math.min(total, start + shardSize);
      const count = end - start;
      const id = this.nextMsgId++;

      const workerRef = this.inlineFallback ? null : this.workers[w];
      const alreadyHasDataset = workerRef ? workerRef.registeredDatasets.has(activeDatasetId) : false;
      const packed = alreadyHasDataset
        ? undefined
        : sharedPacked.isShared
          ? sharedPacked
          : packInputToSlab(req.bars, true, false);
      if (workerRef) {
        if (packed) {
          // Keep pool LRU tracking strictly <= worker's 32-entry cache so evicted datasets are re-sent automatically
          if (workerRef.registeredDatasets.size >= 16 && !workerRef.registeredDatasets.has(activeDatasetId)) {
            const oldest = workerRef.registeredDatasets.values().next().value;
            if (oldest !== undefined) workerRef.registeredDatasets.delete(oldest);
          }
          workerRef.registeredDatasets.delete(activeDatasetId);
          workerRef.registeredDatasets.add(activeDatasetId);
        } else {
          // Refresh LRU order on hit
          workerRef.registeredDatasets.delete(activeDatasetId);
          workerRef.registeredDatasets.add(activeDatasetId);
        }
      }

      const msg: WorkerRequestMessage = {
        id,
        type: 'optimizeShard',
        datasetId: activeDatasetId,
        packed,
        strategyId: req.strategyId,
        ruleDoc: req.ruleDoc,
        ...(precomputedPlans
          ? { plans: precomputedPlans.slice(start, end) }
          : { baseParams: req.baseParams, grids: req.grids, planCount: count }),
        planStartIndex: start,
        spec: req.spec,
        engineOpts: req.engineOpts,
        objective: req.objective || 'sharpe',
        periodsPerYear: req.periodsPerYear || 252,
        useMarketRules: Boolean(req.useMarketRules),
        captureReturnsForCscv: Boolean(req.captureReturnsForCscv),
      };

      const transfer =
        packed && !packed.isShared && !this.inlineFallback
          ? [packed.buffer as ArrayBuffer]
          : [];
      const p = this.callWorker(w, msg, transfer)
        .catch((err) => {
          // Self-heal if worker cache was evicted under heavy dataset churn
          if (
            !packed &&
            err instanceof Error &&
            err.message.includes('Worker missing cached dataset')
          ) {
            const retryPacked = sharedPacked.isShared
              ? sharedPacked
              : packInputToSlab(req.bars, true, false);
            const retryId = this.nextMsgId++;
            const retryTransfer =
              !retryPacked.isShared && !this.inlineFallback
                ? [retryPacked.buffer as ArrayBuffer]
                : [];
            if (workerRef) {
              workerRef.registeredDatasets.delete(activeDatasetId);
              workerRef.registeredDatasets.add(activeDatasetId);
            }
            return this.callWorker(w, { ...msg, id: retryId, packed: retryPacked }, retryTransfer);
          }
          throw err;
        })
        .then((resp) => {
          completed += count;
          req.onProgress?.(completed, total);
          return resp;
        });
      tasks.push(p);
    }

    // Generate plan objects on main thread concurrently while workers crunch in parallel
    const plans =
      precomputedPlans ??
      (gridPlans(req.baseParams || {}, req.grids) as Array<Record<string, unknown>>);

    const responses = await Promise.all(tasks);
    const merged: GridShardRowResult[] = new Array(total);
    let writePos = 0;
    let cacheHits = 0;
    let cacheMisses = 0;

    for (const r of responses) {
      if (r.ok && r.type === 'optimizeShard') {
        const slab = r.metricsSlab;
        const count = slab.length / 18;
        for (let k = 0; k < count; k++) {
          const b = k * 18;
          const planIndex = slab[b];
          const ann = slab[b + 6];
          const sh = slab[b + 7];
          const cal = slab[b + 8];
          const ppSr = slab[b + 14];
          const sk = slab[b + 15];
          const kt = slab[b + 16];
          const st = slab[b + 17];
          merged[writePos++] = {
            planIndex,
            params: plans[planIndex],
            score: slab[b + 1],
            metrics: {
              capital: slab[b + 2],
              finalEquity: slab[b + 3],
              ruined: slab[b + 4] === 1,
              totalReturn: slab[b + 5],
              annualReturn: Number.isNaN(ann) ? null : ann,
              sharpe: Number.isNaN(sh) ? null : sh,
              calmar: Number.isNaN(cal) ? null : cal,
              maxDDPct: slab[b + 9],
              trades: slab[b + 10],
              winRate: slab[b + 11],
              payoffRatio: slab[b + 12],
              totalFees: slab[b + 13],
              perPeriodSr: Number.isNaN(ppSr) ? undefined : ppSr,
              skew: Number.isNaN(sk) ? undefined : sk,
              kurt: Number.isNaN(kt) ? undefined : kt,
              sampleT: st > 0 ? st : undefined,
            },
            dailyReturns: r.dailyReturns?.[k],
          };
        }
        cacheHits += r.cacheHits;
        cacheMisses += r.cacheMisses;
      }
    }
    merged.length = writePos;

    // Deterministic sorting identical to rankResults in src/report/optimizer.js
    merged.sort((a, b) => b.score - a.score || a.planIndex - b.planIndex);

    const n = merged.length;
    const ranked: RankedOptimizationRow[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const item = merged[i];
      ranked[i] = {
        rank: i + 1,
        percentile: n > 1 ? (n - i) / n : 1,
        params: item.params,
        score: item.score,
        metrics: item.metrics,
        dailyReturns: item.dailyReturns,
      };
    }

    const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    return {
      total: n,
      workersUsed: tasks.length,
      elapsedMs,
      rows: ranked,
      best: ranked[0]?.params ?? null,
      cacheHits,
      cacheMisses,
    };
  }

  async scanSectors(
    sectors: ReadonlyArray<{ code: string; name: string; bars: readonly BarRecord[] | ColumnarBars }>,
  ): Promise<{ rows: SectorScanRowResult[]; elapsedMs: number; workersUsed: number }> {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    await this.ensureInitialized();

    if (!sectors.length) {
      return { rows: [], elapsedMs: 0, workersUsed: 0 };
    }

    const poolSize = this.inlineFallback ? 1 : Math.min(this.workers.length, Math.max(1, Math.ceil(sectors.length / 6)));
    const shardSize = Math.ceil(sectors.length / poolSize);
    const tasks: Array<Promise<WorkerResponseMessage>> = [];

    for (let w = 0; w < poolSize; w++) {
      const start = w * shardSize;
      if (start >= sectors.length) break;
      const slice = sectors.slice(start, Math.min(sectors.length, start + shardSize));
      const transfer: ArrayBuffer[] = [];
      const items = slice.map((s) => {
        const col = isColumnarBars(s.bars) ? s.bars : barsToColumnar(s.bars, `sec_${s.code}`);
        const packed = packColumnarSlab(col);
        if (!this.inlineFallback && !packed.isShared) transfer.push(packed.buffer as ArrayBuffer);
        return { code: s.code, name: s.name, packed };
      });
      const id = this.nextMsgId++;
      tasks.push(this.callWorker(w, { id, type: 'scanSectorsShard', items }, transfer));
    }

    const responses = await Promise.all(tasks);
    const rows: SectorScanRowResult[] = [];
    for (const r of responses) {
      if (r.ok && r.type === 'scanSectorsShard') {
        rows.push(...r.rows);
      }
    }
    const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    return { rows, elapsedMs, workersUsed: tasks.length };
  }

  async runMonteCarlo(
    trades: Array<{ netPnL: number }>,
    options: Record<string, unknown> = {},
  ): Promise<unknown> {
    await this.ensureInitialized();
    const id = this.nextMsgId++;
    const resp = await this.callWorker(0, {
      id,
      type: 'monteCarlo',
      trades,
      options,
    });
    if (resp.ok && resp.type === 'monteCarlo') {
      return resp.result;
    }
    throw new Error('Monte Carlo worker returned unexpected message');
  }

  async destroy(): Promise<void> {
    const active = this.workers.splice(0, this.workers.length);
    this.initPromise = null;
    await Promise.all(active.map((w) => w.terminate()));
  }
}

let sharedPool: BacktestWorkerPool | null = null;

export function getSharedWorkerPool(): BacktestWorkerPool {
  if (!sharedPool) {
    sharedPool = new BacktestWorkerPool();
  }
  return sharedPool;
}
