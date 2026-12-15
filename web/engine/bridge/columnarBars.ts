/**
 * 列式数据结构桥接与指标结果 LRU 缓存 (web/engine/bridge/columnarBars.ts)
 *
 * 设计目标：
 *   1. 将 JS 对象数组 Bar[] 一次性转为连续 Float64Array 列式内存（ts/open/high/low/close/volume + 预缓存对数值 log*）；
 *   2. 支持打包为单块连续 ArrayBuffer，通过 Web Worker / worker_threads Transferable 零拷贝传输；
 *   3. 提供确定性、无前视泄漏的列式技术指标计算与 LRU 缓存（EMA / SMA / Wilder ATR / Donchian / Chandelier），
 *      与 src/strategy/indicators.js 及 src/analysis/common.js 保持逐位数学一致。
 */

export interface BarRecord {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  settlement?: number;
  ma5?: number | null;
  ma10?: number | null;
  ma20?: number | null;
  ma60?: number | null;
}

export interface ColumnarBars {
  datasetId: string;
  length: number;
  ts: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
  logOpen: Float64Array;
  logHigh: Float64Array;
  logLow: Float64Array;
  logClose: Float64Array;
  ma5: Float64Array;
  ma10: Float64Array;
  ma20: Float64Array;
  ma60: Float64Array;
  logMa5: Float64Array;
  logMa10: Float64Array;
  logMa20: Float64Array;
  logMa60: Float64Array;
  allPositive: boolean;
  dates: string[];
}

export interface PackedColumnarSlab {
  datasetId: string;
  length: number;
  buffer: ArrayBuffer | SharedArrayBuffer;
  dates?: string[];
  isDaily?: boolean;
  isShared?: boolean;
}

let autoDatasetSeq = 1;

/**
 * Safari / iOS 安全的日期转 UTC 毫秒解析器（兼容 YYYY-MM-DD 与 YYYY-MM-DD HH:mm）。
 */
export function parseBarDateMs(dateStr: string): number {
  const s = String(dateStr || '').trim();
  if (s.length >= 10 && s.charCodeAt(4) === 45 && s.charCodeAt(7) === 45) {
    const y = Number(s.slice(0, 4));
    const m = Number(s.slice(5, 7)) - 1;
    const d = Number(s.slice(8, 10));
    if (s.length >= 16 && s.charCodeAt(13) === 58) {
      const hh = Number(s.slice(11, 13));
      const mm = Number(s.slice(14, 16));
      return Date.UTC(y, m, d, hh, mm);
    }
    return Date.UTC(y, m, d);
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function formatUtcDateMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '1970-01-01';
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = d.getUTCHours();
  const mm = d.getUTCMinutes();
  if (hh !== 0 || mm !== 0) {
    return `${y}-${m}-${day} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }
  return `${y}-${m}-${day}`;
}

export function computeDatasetFingerprint(bars: readonly BarRecord[]): string {
  const n = bars.length;
  if (n === 0) return 'empty_0';
  const first = bars[0];
  const mid = bars[n >> 1];
  const last = bars[n - 1];
  return `col_${n}_${first.date}_${first.open.toFixed(4)}_${mid.close.toFixed(4)}_${last.date}_${last.close.toFixed(4)}`;
}

/**
 * 将紧凑元组 K 线 [[date, open, high, low, close, volume?], ...] 转为标准 BarRecord[]。
 */
export function tuplesToBars(
  tuples: ReadonlyArray<readonly [string, number, number, number, number, number?]>,
): BarRecord[] {
  const out: BarRecord[] = [];
  for (let i = 0; i < tuples.length; i++) {
    const row = tuples[i];
    if (!Array.isArray(row) || row.length < 5) continue;
    const o = Number(row[1]);
    const hRaw = Number(row[2]);
    const lRaw = Number(row[3]);
    const c = Number(row[4]);
    if (!Number.isFinite(o) || !Number.isFinite(c) || !Number.isFinite(hRaw) || !Number.isFinite(lRaw)) {
      continue;
    }
    const high = Math.max(o, hRaw, lRaw, c);
    const low = Math.min(o, hRaw, lRaw, c);
    const volume = row.length > 5 && Number.isFinite(Number(row[5])) ? Number(row[5]) : 0;
    out.push({
      date: String(row[0]),
      open: o,
      high,
      low,
      close: c,
      volume,
    });
  }
  return out;
}

/**
 * 对象数组 BarRecord[] -> 列式 Float64Array 结构（含一次性预计算的 log* 与均线列）。
 */
export function barsToColumnar(bars: readonly BarRecord[], datasetId?: string): ColumnarBars {
  const n = bars.length;
  const id = datasetId || `${computeDatasetFingerprint(bars)}_${autoDatasetSeq++}`;
  const ts = new Float64Array(n);
  const open = new Float64Array(n);
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  const close = new Float64Array(n);
  const volume = new Float64Array(n);
  const logOpen = new Float64Array(n);
  const logHigh = new Float64Array(n);
  const logLow = new Float64Array(n);
  const logClose = new Float64Array(n);
  const dates = new Array<string>(n);

  let allPositive = n > 0;

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const o = Number(b.open);
    const h = Number(b.high);
    const l = Number(b.low);
    const c = Number(b.close);
    const v = Number(b.volume) || 0;

    dates[i] = String(b.date);
    ts[i] = parseBarDateMs(dates[i]);
    open[i] = o;
    high[i] = h;
    low[i] = l;
    close[i] = c;
    volume[i] = v;

    if (o > 0 && h > 0 && l > 0 && c > 0) {
      logOpen[i] = Math.log(o);
      logHigh[i] = Math.log(h);
      logLow[i] = Math.log(l);
      logClose[i] = Math.log(c);
    } else {
      allPositive = false;
      logOpen[i] = o > 0 ? Math.log(o) : Number.NaN;
      logHigh[i] = h > 0 ? Math.log(h) : Number.NaN;
      logLow[i] = l > 0 ? Math.log(l) : Number.NaN;
      logClose[i] = c > 0 ? Math.log(c) : Number.NaN;
    }
  }

  const ma5 = smaColumnar(close, 5);
  const ma10 = smaColumnar(close, 10);
  const ma20 = smaColumnar(close, 20);
  const ma60 = smaColumnar(close, 60);

  const toLogSeries = (arr: Float64Array): Float64Array => {
    const res = new Float64Array(arr.length);
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      res[i] = v > 0 ? Math.log(v) : Number.NaN;
    }
    return res;
  };
  const logMa5 = toLogSeries(ma5);
  const logMa10 = toLogSeries(ma10);
  const logMa20 = toLogSeries(ma20);
  const logMa60 = toLogSeries(ma60);

  return {
    datasetId: id,
    length: n,
    ts,
    open,
    high,
    low,
    close,
    volume,
    logOpen,
    logHigh,
    logLow,
    logClose,
    ma5,
    ma10,
    ma20,
    ma60,
    logMa5,
    logMa10,
    logMa20,
    logMa60,
    allPositive,
    dates,
  };
}

/**
 * 列式 Float64Array 结构 -> 标准 BarRecord[]（供 BacktestEngine / TradingEngine 直接消费）。
 */
export function columnarToBars(col: Pick<ColumnarBars, 'length' | 'ts' | 'open' | 'high' | 'low' | 'close' | 'volume'> & { dates?: string[] }): BarRecord[] {
  const n = col.length;
  const out = new Array<BarRecord>(n);
  const hasDates = Array.isArray(col.dates) && col.dates.length === n;
  for (let i = 0; i < n; i++) {
    out[i] = {
      date: hasDates ? col.dates![i] : formatUtcDateMs(col.ts[i]),
      open: col.open[i],
      high: col.high[i],
      low: col.low[i],
      close: col.close[i],
      volume: col.volume[i],
    };
  }
  return out;
}

/**
 * 打包为单块连续 ArrayBuffer / SharedArrayBuffer（6 列 * N * 8 bytes），用于 Worker 零拷贝传输或跨核共享。
 */
export function packColumnarSlab(
  col: ColumnarBars,
  omitDailyDates = false,
  useSharedBuffer = false,
): PackedColumnarSlab {
  const n = col.length;
  const canShare = useSharedBuffer && typeof SharedArrayBuffer !== 'undefined';
  const buf: ArrayBuffer | SharedArrayBuffer = canShare
    ? new SharedArrayBuffer(n * 6 * 8)
    : new ArrayBuffer(n * 6 * 8);
  const slab = new Float64Array(buf);
  slab.set(col.ts, 0);
  slab.set(col.open, n);
  slab.set(col.high, n * 2);
  slab.set(col.low, n * 3);
  slab.set(col.close, n * 4);
  slab.set(col.volume, n * 5);
  let isDaily = n > 0 && col.dates.length === n;
  if (isDaily) {
    for (let i = 0; i < n; i++) {
      if (col.dates[i].length > 10) {
        isDaily = false;
        break;
      }
    }
  }
  const canOmitDates = omitDailyDates && isDaily;
  return {
    datasetId: col.datasetId,
    length: n,
    buffer: buf,
    dates: canOmitDates ? undefined : col.dates,
    isDaily,
    isShared: canShare,
  };
}

/**
 * 直接将 BarRecord[] 或 ColumnarBars 一次性写入单块 SharedArrayBuffer / ArrayBuffer（跳过主线程无用的 Math.log 与均线预计算）。
 */
export function packInputToSlab(
  input: readonly BarRecord[] | ColumnarBars,
  omitDailyDates = true,
  useSharedBuffer = true,
): PackedColumnarSlab {
  if (
    input &&
    typeof (input as ColumnarBars).datasetId === 'string' &&
    (input as ColumnarBars).close instanceof Float64Array
  ) {
    return packColumnarSlab(input as ColumnarBars, omitDailyDates, useSharedBuffer);
  }
  const bars = input as readonly BarRecord[];
  const n = bars.length;
  const id = `${computeDatasetFingerprint(bars)}_${autoDatasetSeq++}`;
  const canShare = useSharedBuffer && typeof SharedArrayBuffer !== 'undefined';
  const buf: ArrayBuffer | SharedArrayBuffer = canShare
    ? new SharedArrayBuffer(n * 6 * 8)
    : new ArrayBuffer(n * 6 * 8);
  const slab = new Float64Array(buf);
  let isDaily = n > 0;
  let dates: string[] | undefined;

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const dStr = String(b.date);
    if (dStr.length > 10 && isDaily) {
      isDaily = false;
    }
    slab[i] = parseBarDateMs(dStr);
    slab[n + i] = Number(b.open);
    slab[n * 2 + i] = Number(b.high);
    slab[n * 3 + i] = Number(b.low);
    slab[n * 4 + i] = Number(b.close);
    slab[n * 5 + i] = Number(b.volume) || 0;
  }

  if (!omitDailyDates || !isDaily) {
    dates = new Array<string>(n);
    for (let i = 0; i < n; i++) dates[i] = String(bars[i].date);
  }

  return {
    datasetId: id,
    length: n,
    buffer: buf,
    dates,
    isDaily,
    isShared: canShare,
  };
}

/**
 * 在 Worker 侧零拷贝创建视图（不复制底层 ArrayBuffer / SharedArrayBuffer 内存，日线惰性还原日期字符串）。
 */
export function unpackColumnarSlab(packed: PackedColumnarSlab): {
  datasetId: string;
  length: number;
  ts: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
  isDaily: boolean;
  dates: string[];
} {
  const n = packed.length;
  const ts = new Float64Array(packed.buffer, 0, n);
  const open = new Float64Array(packed.buffer, n * 8, n);
  const high = new Float64Array(packed.buffer, n * 16, n);
  const low = new Float64Array(packed.buffer, n * 24, n);
  const close = new Float64Array(packed.buffer, n * 32, n);
  const volume = new Float64Array(packed.buffer, n * 40, n);
  const explicitDates =
    Array.isArray(packed.dates) && packed.dates.length === n ? packed.dates : null;
  let lazyDates: string[] | null = explicitDates;

  return {
    datasetId: packed.datasetId,
    length: n,
    ts,
    open,
    high,
    low,
    close,
    volume,
    isDaily: Boolean(packed.isDaily),
    get dates(): string[] {
      if (!lazyDates) {
        lazyDates = Array.from({ length: n }, (_, i) => formatUtcDateMs(ts[i]));
      }
      return lazyDates;
    },
  };
}

// ---------------------------------------------------------------------------
// Vectorized Float64Array Indicators (100% parity with src/strategy/indicators.js)
// Warmup prefix uses NaN instead of null.
// ---------------------------------------------------------------------------

export function smaColumnar(values: Float64Array, period: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  out.fill(Number.NaN);
  if (period <= 0 || n < period) return out;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function emaColumnar(values: Float64Array, period: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  out.fill(Number.NaN);
  if (period <= 0 || n < period) return out;
  const k = 2 / (period + 1);
  const oneMinusK = 1 - k;
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  let prev = seed / period;
  out[period - 1] = prev;
  for (let i = period; i < n; i++) {
    prev = values[i] * k + prev * oneMinusK;
    out[i] = prev;
  }
  return out;
}

export function atrColumnar(
  high: Float64Array,
  low: Float64Array,
  close: Float64Array,
  period = 14,
): Float64Array {
  const n = close.length;
  const out = new Float64Array(n);
  out.fill(Number.NaN);
  if (period <= 0 || n < period) return out;

  let sum = 0;
  for (let i = 0; i < period; i++) {
    let tr: number;
    if (i === 0) {
      tr = high[0] - low[0];
    } else {
      const pc = close[i - 1];
      const hl = high[i] - low[i];
      const hc = Math.abs(high[i] - pc);
      const lc = Math.abs(low[i] - pc);
      tr = hl >= hc ? (hl >= lc ? hl : lc) : hc >= lc ? hc : lc;
    }
    sum += tr;
  }
  let prev = sum / period;
  out[period - 1] = prev;

  const pMinus1 = period - 1;
  const invP = 1 / period;
  for (let i = period; i < n; i++) {
    const pc = close[i - 1];
    const hl = high[i] - low[i];
    const hc = Math.abs(high[i] - pc);
    const lc = Math.abs(low[i] - pc);
    const tr = hl >= hc ? (hl >= lc ? hl : lc) : hc >= lc ? hc : lc;
    prev = (prev * pMinus1 + tr) * invP;
    out[i] = prev;
  }
  return out;
}

/**
 * O(N) 单调队列计算截至上一根（不含本根 i）的过去 period 根极值，严格对齐 priorExtreme(bars, period, field)。
 */
export function priorHighColumnar(high: Float64Array, period: number): Float64Array {
  const n = high.length;
  const out = new Float64Array(n);
  out.fill(Number.NaN);
  if (period <= 0 || n <= period) return out;

  const dq = new Int32Array(n);
  let head = 0;
  let tail = 0;

  for (let j = 0; j < n - 1; j++) {
    const v = high[j];
    while (tail > head && high[dq[tail - 1]] <= v) tail--;
    dq[tail++] = j;
    const targetIdx = j + 1;
    const minValid = targetIdx - period;
    while (tail > head && dq[head] < minValid) head++;
    if (targetIdx >= period) {
      out[targetIdx] = high[dq[head]];
    }
  }
  return out;
}

export function priorLowColumnar(low: Float64Array, period: number): Float64Array {
  const n = low.length;
  const out = new Float64Array(n);
  out.fill(Number.NaN);
  if (period <= 0 || n <= period) return out;

  const dq = new Int32Array(n);
  let head = 0;
  let tail = 0;

  for (let j = 0; j < n - 1; j++) {
    const v = low[j];
    while (tail > head && low[dq[tail - 1]] >= v) tail--;
    dq[tail++] = j;
    const targetIdx = j + 1;
    const minValid = targetIdx - period;
    while (tail > head && dq[head] < minValid) head++;
    if (targetIdx >= period) {
      out[targetIdx] = low[dq[head]];
    }
  }
  return out;
}

/**
 * O(N) 单调队列计算含当前根 [max(0, i - look + 1) .. i] 的滚动最高/最低（供 Chandelier 22 日吊灯止损一次性复用）。
 */
export function rollingInclusiveHighColumnar(high: Float64Array, look = 22): Float64Array {
  const n = high.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  const dq = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < n; i++) {
    const v = high[i];
    while (tail > head && high[dq[tail - 1]] <= v) tail--;
    dq[tail++] = i;
    const minValid = i - look + 1;
    while (tail > head && dq[head] < minValid) head++;
    out[i] = high[dq[head]];
  }
  return out;
}

export function rollingInclusiveLowColumnar(low: Float64Array, look = 22): Float64Array {
  const n = low.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  const dq = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < n; i++) {
    const v = low[i];
    while (tail > head && low[dq[tail - 1]] >= v) tail--;
    dq[tail++] = i;
    const minValid = i - look + 1;
    while (tail > head && dq[head] < minValid) head++;
    out[i] = low[dq[head]];
  }
  return out;
}

/**
 * 列式指标 LRU 缓存：同一份 K 线在 1,000 组参数寻优时，EMA(10) 只算 1 次而非 100 次。
 */
export class IndicatorLRUCache {
  private readonly maxEntries: number;
  private readonly store = new Map<string, Float64Array>();
  public hits = 0;
  public misses = 0;

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  private readonly auxStore = new Map<string, unknown>();

  get size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
    this.auxStore.clear();
    this.hits = 0;
    this.misses = 0;
  }

  getOrComputeAux<T>(key: string, compute: () => T): T {
    const existing = this.auxStore.get(key) as T | undefined;
    if (existing !== undefined) {
      this.hits++;
      return existing;
    }
    this.misses++;
    const val = compute();
    if (this.auxStore.size >= this.maxEntries) {
      const oldestKey = this.auxStore.keys().next().value;
      if (oldestKey !== undefined) this.auxStore.delete(oldestKey);
    }
    this.auxStore.set(key, val);
    return val;
  }

  getOrCompute(key: string, compute: () => Float64Array): Float64Array {
    const existing = this.store.get(key);
    if (existing !== undefined) {
      this.hits++;
      this.store.delete(key);
      this.store.set(key, existing);
      return existing;
    }
    this.misses++;
    const val = compute();
    if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, val);
    return val;
  }

  ema(datasetId: string, close: Float64Array, period: number): Float64Array {
    return this.getOrCompute(`${datasetId}:ema:${period}`, () => emaColumnar(close, period));
  }

  sma(datasetId: string, values: Float64Array, period: number, tag = 'close'): Float64Array {
    return this.getOrCompute(`${datasetId}:sma:${tag}:${period}`, () => smaColumnar(values, period));
  }

  atr(
    datasetId: string,
    high: Float64Array,
    low: Float64Array,
    close: Float64Array,
    period = 14,
  ): Float64Array {
    return this.getOrCompute(`${datasetId}:atr:${period}`, () => atrColumnar(high, low, close, period));
  }

  priorHigh(datasetId: string, high: Float64Array, period: number): Float64Array {
    return this.getOrCompute(`${datasetId}:priorHi:${period}`, () => priorHighColumnar(high, period));
  }

  priorLow(datasetId: string, low: Float64Array, period: number): Float64Array {
    return this.getOrCompute(`${datasetId}:priorLo:${period}`, () => priorLowColumnar(low, period));
  }

  rollingHigh(datasetId: string, high: Float64Array, look = 22): Float64Array {
    return this.getOrCompute(`${datasetId}:rollHi:${look}`, () => rollingInclusiveHighColumnar(high, look));
  }

  rollingLow(datasetId: string, low: Float64Array, look = 22): Float64Array {
    return this.getOrCompute(`${datasetId}:rollLo:${look}`, () => rollingInclusiveLowColumnar(low, look));
  }
}

export interface TypedSignalBuffers {
  hasSignal: Uint8Array;
  dir: Int8Array;
  stop: Float64Array;
  trail: Float64Array;
  useDirLookup?: boolean;
  stopLong?: Float64Array | null;
  stopShort?: Float64Array | null;
  trailLong?: Float64Array | null;
  trailShort?: Float64Array | null;
}

export function createTypedSignalBuffers(length: number): TypedSignalBuffers {
  return {
    hasSignal: new Uint8Array(length),
    dir: new Int8Array(length),
    stop: new Float64Array(length),
    trail: new Float64Array(length),
    useDirLookup: false,
    stopLong: null,
    stopShort: null,
    trailLong: null,
    trailShort: null,
  };
}

/**
 * 零堆分配纯 TypedArray 版 maCross 信号生成器（100% L1 Cache 驻留，复用 (fast,slow) 方向向量与 (stopAtr,trailAtr) 轨道向量，与 maCross.signals 逐根逐位等价）。
 */
export function buildMaCrossSignalsTyped(
  col: {
    datasetId: string;
    length: number;
    high: Float64Array;
    low: Float64Array;
    close: Float64Array;
  },
  params: Record<string, unknown>,
  cache: IndicatorLRUCache,
  buf: TypedSignalBuffers,
): TypedSignalBuffers {
  const fast = Number(params.fast ?? 10);
  const slow = Number(params.slow ?? 30);
  const atrLen = Number(params.atrLen ?? 14);
  const stopAtr = Number(params.stopAtr ?? 0);
  const trailAtr = Number(params.trailAtr ?? 3);
  const mode = params.mode === 'sma' ? 'sma' : 'ema';
  const bothWays = params.bothWays !== false;
  const n = col.length;

  const dirPack = cache.getOrComputeAux<{ hasSignal: Uint8Array; dir: Int8Array }>(
    `${col.datasetId}:maDir:${mode}:${fast}:${slow}:${bothWays ? 1 : 0}`,
    () => {
      const f =
        mode === 'sma'
          ? cache.sma(col.datasetId, col.close, fast)
          : cache.ema(col.datasetId, col.close, fast);
      const s =
        mode === 'sma'
          ? cache.sma(col.datasetId, col.close, slow)
          : cache.ema(col.datasetId, col.close, slow);
      const hs = new Uint8Array(n);
      const da = new Int8Array(n);
      for (let i = 0; i < n; i++) {
        const fi = f[i];
        const si = s[i];
        if (Number.isNaN(fi) || Number.isNaN(si)) continue;
        const d = fi > si ? 1 : bothWays ? -1 : 0;
        if (d !== 0) {
          hs[i] = 1;
          da[i] = d;
        }
      }
      return { hasSignal: hs, dir: da };
    },
  );

  let stopLong: Float64Array | null = null;
  let stopShort: Float64Array | null = null;
  if (stopAtr) {
    const stopPair = cache.getOrComputeAux<{ long: Float64Array; short: Float64Array }>(
      `${col.datasetId}:atrStop:${atrLen}:${stopAtr}`,
      () => {
        const a = cache.atr(col.datasetId, col.high, col.low, col.close, atrLen);
        const close = col.close;
        const lg = new Float64Array(n);
        const sh = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          const ai = Number.isNaN(a[i]) ? 0 : a[i];
          const off = stopAtr * ai;
          lg[i] = close[i] - off;
          sh[i] = close[i] + off;
        }
        return { long: lg, short: sh };
      },
    );
    stopLong = stopPair.long;
    stopShort = stopPair.short;
  }

  let trailLong: Float64Array | null = null;
  let trailShort: Float64Array | null = null;
  if (trailAtr) {
    const trailPair = cache.getOrComputeAux<{ long: Float64Array; short: Float64Array }>(
      `${col.datasetId}:chand:${atrLen}:${trailAtr}`,
      () => {
        const a = cache.atr(col.datasetId, col.high, col.low, col.close, atrLen);
        const peak22 = cache.rollingHigh(col.datasetId, col.high, 22);
        const trough22 = cache.rollingLow(col.datasetId, col.low, 22);
        const lg = new Float64Array(n);
        const sh = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          const ai = a[i];
          if (!Number.isNaN(ai) && ai !== 0) {
            const off = trailAtr * ai;
            lg[i] = peak22[i] - off;
            sh[i] = trough22[i] + off;
          } else {
            lg[i] = Number.NaN;
            sh[i] = Number.NaN;
          }
        }
        return { long: lg, short: sh };
      },
    );
    trailLong = trailPair.long;
    trailShort = trailPair.short;
  }

  return {
    hasSignal: dirPack.hasSignal,
    dir: dirPack.dir,
    stop: buf.stop,
    trail: buf.trail,
    useDirLookup: true,
    stopLong,
    stopShort,
    trailLong,
    trailShort,
  };
}

/**
 * 零堆分配纯 TypedArray 版 donchianBreak 信号生成器（与 donchianBreak.signals 逐根逐位等价）。
 */
export function buildDonchianSignalsTyped(
  col: {
    datasetId: string;
    length: number;
    high: Float64Array;
    low: Float64Array;
    close: Float64Array;
  },
  params: Record<string, unknown>,
  cache: IndicatorLRUCache,
  buf: TypedSignalBuffers,
): TypedSignalBuffers {
  const entry = Number(params.entry ?? 20);
  const exit = Number(params.exit ?? 10);
  const atrLen = Number(params.atrLen ?? 14);
  const stopAtr = Number(params.stopAtr ?? 2);
  const bothWays = params.bothWays !== false;

  const a = cache.atr(col.datasetId, col.high, col.low, col.close, atrLen);
  const hh = cache.priorHigh(col.datasetId, col.high, entry);
  const ll = cache.priorLow(col.datasetId, col.low, entry);
  const exH = cache.priorHigh(col.datasetId, col.high, exit);
  const exL = cache.priorLow(col.datasetId, col.low, exit);

  const n = col.length;
  const close = col.close;
  const { hasSignal, dir: dirArr, stop: stopArr, trail: trailArr } = buf;
  let state = 0;

  for (let i = 0; i < n; i++) {
    const hhi = hh[i];
    const lli = ll[i];
    if (Number.isNaN(hhi) || Number.isNaN(lli)) {
      hasSignal[i] = 0;
      continue;
    }
    const c = close[i];
    if (state === 0) {
      if (c > hhi) state = 1;
      else if (bothWays && c < lli) state = -1;
    } else if (state === 1) {
      if (c < exL[i]) state = bothWays && c < lli ? -1 : 0;
    } else if (state === -1) {
      if (c > hhi) state = 1;
      else if (c > exH[i]) state = 0;
    }

    if (state === 0) {
      hasSignal[i] = 0;
      continue;
    }

    hasSignal[i] = 1;
    dirArr[i] = state;
    if (stopAtr) {
      const ai = Number.isNaN(a[i]) ? 0 : a[i];
      stopArr[i] = state === 1 ? c - stopAtr * ai : c + stopAtr * ai;
    } else {
      stopArr[i] = Number.NaN;
    }
    trailArr[i] = Number.NaN;
  }

  return buf;
}

export interface StrategySignalItem {
  i: number;
  dir: -1 | 0 | 1;
  stop?: number | null;
  target?: number | null;
  trail?: number | null;
  reason?: string;
}

/**
 * 基于列式内存 + IndicatorLRUCache 的 maCross 信号生成器，与 src/strategy/library.js 的 maCross.signals 逐根完全等价。
 */
export function buildMaCrossSignalsColumnar(
  col: {
    datasetId: string;
    length: number;
    high: Float64Array;
    low: Float64Array;
    close: Float64Array;
  },
  params: Record<string, unknown>,
  cache: IndicatorLRUCache,
  outBuf?: Array<StrategySignalItem | null>,
  slotPool?: StrategySignalItem[],
): Array<StrategySignalItem | null> {
  const fast = Number(params.fast ?? 10);
  const slow = Number(params.slow ?? 30);
  const atrLen = Number(params.atrLen ?? 14);
  const stopAtr = Number(params.stopAtr ?? 0);
  const trailAtr = Number(params.trailAtr ?? 3);
  const mode = params.mode === 'sma' ? 'sma' : 'ema';
  const bothWays = params.bothWays !== false;

  const f =
    mode === 'sma'
      ? cache.sma(col.datasetId, col.close, fast)
      : cache.ema(col.datasetId, col.close, fast);
  const s =
    mode === 'sma'
      ? cache.sma(col.datasetId, col.close, slow)
      : cache.ema(col.datasetId, col.close, slow);
  const a = cache.atr(col.datasetId, col.high, col.low, col.close, atrLen);
  const peak22 = trailAtr ? cache.rollingHigh(col.datasetId, col.high, 22) : null;
  const trough22 = trailAtr ? cache.rollingLow(col.datasetId, col.low, 22) : null;

  const n = col.length;
  const out = outBuf && outBuf.length === n ? outBuf : new Array<StrategySignalItem | null>(n);
  const close = col.close;

  for (let i = 0; i < n; i++) {
    const fi = f[i];
    const si = s[i];
    if (Number.isNaN(fi) || Number.isNaN(si)) {
      out[i] = null;
      continue;
    }

    let dir: -1 | 0 | 1 = 0;
    let reason: string | undefined;
    if (i > 0 && !Number.isNaN(f[i - 1]) && !Number.isNaN(s[i - 1])) {
      if (f[i - 1] <= s[i - 1] && fi > si) {
        dir = 1;
        reason = '均线金叉';
      } else if (f[i - 1] >= s[i - 1] && fi < si) {
        dir = bothWays ? -1 : 0;
        reason = bothWays ? '均线死叉(反手)' : '均线死叉(平仓)';
      } else {
        dir = fi > si ? 1 : bothWays ? -1 : 0;
      }
    } else {
      dir = fi > si ? 1 : bothWays ? -1 : 0;
    }

    if (dir === 0) {
      out[i] = null;
      continue;
    }

    let sig: StrategySignalItem;
    if (slotPool) {
      sig = slotPool[i];
      sig.i = i;
      sig.dir = dir;
      sig.reason = reason || '';
      sig.stop = null;
      sig.trail = null;
    } else {
      sig = reason ? { i, dir, reason } : { i, dir };
    }
    const ai = a[i];
    if (stopAtr) {
      const atrOrZero = Number.isNaN(ai) ? 0 : ai;
      sig.stop = dir === 1 ? close[i] - stopAtr * atrOrZero : close[i] + stopAtr * atrOrZero;
    }
    if (trailAtr && !Number.isNaN(ai) && ai !== 0 && peak22 && trough22) {
      sig.trail = dir === 1 ? peak22[i] - trailAtr * ai : trough22[i] + trailAtr * ai;
    }
    out[i] = sig;
  }

  return out;
}

/**
 * 基于列式内存 + IndicatorLRUCache 的 donchianBreak 信号生成器，与 src/strategy/library.js 的 donchianBreak.signals 逐根等价。
 */
export function buildDonchianSignalsColumnar(
  col: {
    datasetId: string;
    length: number;
    high: Float64Array;
    low: Float64Array;
    close: Float64Array;
  },
  params: Record<string, unknown>,
  cache: IndicatorLRUCache,
  outBuf?: Array<StrategySignalItem | null>,
  slotPool?: StrategySignalItem[],
): Array<StrategySignalItem | null> {
  const entry = Number(params.entry ?? 20);
  const exit = Number(params.exit ?? 10);
  const atrLen = Number(params.atrLen ?? 14);
  const stopAtr = Number(params.stopAtr ?? 2);
  const bothWays = params.bothWays !== false;

  const a = cache.atr(col.datasetId, col.high, col.low, col.close, atrLen);
  const hh = cache.priorHigh(col.datasetId, col.high, entry);
  const ll = cache.priorLow(col.datasetId, col.low, entry);
  const exH = cache.priorHigh(col.datasetId, col.high, exit);
  const exL = cache.priorLow(col.datasetId, col.low, exit);

  const n = col.length;
  const out = new Array<StrategySignalItem | null>(n);
  const close = col.close;
  let state: -1 | 0 | 1 = 0;

  for (let i = 0; i < n; i++) {
    const hhi = hh[i];
    const lli = ll[i];
    if (Number.isNaN(hhi) || Number.isNaN(lli)) {
      out[i] = null;
      continue;
    }
    const c = close[i];
    if (state === 0) {
      if (c > hhi) state = 1;
      else if (bothWays && c < lli) state = -1;
    } else if (state === 1) {
      if (c < exL[i]) state = bothWays && c < lli ? -1 : 0;
    } else if (state === -1) {
      if (c > hhi) state = 1;
      else if (c > exH[i]) state = 0;
    }

    if (state === 0) {
      out[i] = null;
      continue;
    }

    const sig: StrategySignalItem = {
      i,
      dir: state,
      reason: state === 1 ? `突破${entry}日高` : `跌破${entry}日低`,
    };
    if (stopAtr) {
      const ai = Number.isNaN(a[i]) ? 0 : a[i];
      sig.stop = state === 1 ? c - stopAtr * ai : c + stopAtr * ai;
    }
    out[i] = sig;
  }

  return out;
}
