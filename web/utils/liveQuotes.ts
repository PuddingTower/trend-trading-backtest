/**
 * 浏览器直连腾讯实时盘口加载器 (liveQuotes.ts)
 * =================================================
 * 通过动态 <script src="https://qt.gtimg.cn/q=..."> 读取 window['v_' + sym]
 * 天然绕过 GitHub Pages HTTPS CORS 限制，零后端依赖，毫秒级响应。
 */

export interface LiveQuote {
  symbol: string;       // e.g. sh600376
  code: string;         // e.g. 600376
  name: string;
  price: number;
  prevClose: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  chgPct: number;
  date: string;         // YYYY-MM-DD
  time: string;         // HH:MM:SS
  rawTimestamp: string;
  suspended: boolean;
}

export function toTencentSymbol(rawCode: string): string | null {
  const c = String(rawCode || '').trim().toLowerCase();
  if (!c) return null;
  if (c.startsWith('sh') || c.startsWith('sz')) return c;
  if (/^\d{6}$/.test(c)) {
    if (c.startsWith('5') || c.startsWith('6') || c.startsWith('9')) return `sh${c}`;
    if (c.startsWith('0') || c.startsWith('1') || c.startsWith('3')) return `sz${c}`;
  }
  return null;
}

export function isCnTradingHoursNow(now: Date = new Date()): boolean {
  // Convert to UTC+8 (CST)
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60_000;
  const bj = new Date(utcMs + 8 * 3600_000);
  const wd = bj.getDay(); // 0=Sun .. 6=Sat
  if (wd === 0 || wd === 6) return false;
  const hm = bj.getHours() * 60 + bj.getMinutes();
  return hm >= 9 * 60 + 25 && hm <= 15 * 60 + 5;
}

function loadScriptChunk(txSymbols: string[], timeoutMs = 8000): Promise<Map<string, LiveQuote>> {
  return new Promise((resolve) => {
    const out = new Map<string, LiveQuote>();
    if (typeof document === 'undefined' || typeof window === 'undefined' || txSymbols.length === 0) {
      resolve(out);
      return;
    }

    const script = document.createElement('script');
    script.async = true;
    script.charset = 'gbk';
    const bust = Date.now();
    script.src = `https://qt.gtimg.cn/q=${txSymbols.join(',')}?t=${bust}`;

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (script.parentNode) script.parentNode.removeChild(script);
      resolve(out);
    };

    const timer = window.setTimeout(finish, timeoutMs);

    script.onload = () => {
      const win = window as unknown as Record<string, unknown>;
      for (const sym of txSymbols) {
        const raw = win[`v_${sym}`];
        if (typeof raw !== 'string' || !raw.includes('~')) continue;
        const p = raw.split('~');
        if (p.length <= 35) continue;
        const code = String(p[2] || sym.slice(2)).trim();
        const price = Number(p[3] || 0);
        const prevClose = Number(p[4] || 0);
        const open = Number(p[5] || 0);
        const volume = Number(p[6] || 0);
        const chgPct = Number(p[32] || 0);
        const high = Number(p[33] || 0);
        const low = Number(p[34] || 0);
        const ts = String(p[30] || '').trim();
        const date = ts.length >= 8 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : '';
        const time = ts.length >= 14 ? `${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}` : '';
        const suspended = open <= 0 || high <= 0;
        if (price > 0 || prevClose > 0) {
          out.set(code, {
            symbol: sym,
            code,
            name: String(p[1] || '').replace(/\s+/g, ''),
            price: price > 0 ? price : prevClose,
            prevClose,
            open,
            high,
            low,
            volume,
            chgPct: Number.isFinite(chgPct) ? chgPct : 0,
            date,
            time,
            rawTimestamp: ts,
            suspended,
          });
        }
      }
      finish();
    };

    script.onerror = finish;
    document.head.appendChild(script);
  });
}

export async function fetchTencentLiveQuotes(codes: readonly string[]): Promise<Map<string, LiveQuote>> {
  const uniqueSyms: string[] = [];
  const seen = new Set<string>();
  for (const c of codes) {
    const sym = toTencentSymbol(c);
    if (sym && !seen.has(sym)) {
      seen.add(sym);
      uniqueSyms.push(sym);
    }
  }
  const merged = new Map<string, LiveQuote>();
  if (uniqueSyms.length === 0) return merged;

  const chunks: string[][] = [];
  for (let i = 0; i < uniqueSyms.length; i += 35) {
    chunks.push(uniqueSyms.slice(i, i + 35));
  }
  const results = await Promise.all(chunks.map((ch) => loadScriptChunk(ch)));
  for (const map of results) {
    for (const [k, v] of map.entries()) {
      merged.set(k, v);
    }
  }
  return merged;
}
