export type AssetPrecisionKind = 'etf' | 'ashare' | 'futures' | 'index';

const ETF_RE = /^(?:(?:sh|sz|ss)\.?)?(?:51|56|58|159)\d{3,4}(?:\.(?:sh|sz|ss))?$/i;
const FUTURES_THREE_DEC_RE = /^(?:T|TF|TL|TS)\d*$/i;
const FUTURES_TWO_DEC_RE = /^AU\d*$/i;
const FUTURES_ONE_DEC_RE = /^(?:SC|I|JM|J|EC|IF|IH|IC|IM)\d*$/i;
const FUTURES_INT_RE = /^(?:RB|HC|CU|AL|ZN|PB|NI|SN|AG|TA|M|CF|RM|SR|AP|FG|SA|UR|V|PP|L|EG|MA|OI|P|Y|C|CS|JD|LH|SI|LC|AO|BR|SH|PX|PS|BZ|SS|BC|NR|LU|PG|PF|PK|CJ|CY|SF|SM|FU|BU|RU|SP)\d*$/i;

export function inferPriceDecimals(
  codeOrSymbol = '',
  kind?: AssetPrecisionKind,
  tick?: number,
): number {
  if (typeof tick === 'number' && Number.isFinite(tick) && tick > 0) {
    if (tick >= 1) return 0;
    if (tick >= 0.1) return 1;
    if (tick >= 0.01) return 2;
    return 3;
  }

  const clean = String(codeOrSymbol || '').trim();
  if (kind === 'etf' || ETF_RE.test(clean)) return 3;
  if (FUTURES_THREE_DEC_RE.test(clean)) return 3;
  if (FUTURES_TWO_DEC_RE.test(clean)) return 2;
  if (FUTURES_ONE_DEC_RE.test(clean)) return 1;
  if (FUTURES_INT_RE.test(clean)) return 0;
  if (kind === 'futures') return 0;
  return 2;
}

export function formatPrice(
  value: number | null | undefined,
  codeOrSymbol = '',
  kind?: AssetPrecisionKind,
  tick?: number,
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '--';
  const decimals = inferPriceDecimals(codeOrSymbol, kind, tick);
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value);
}

export interface SignedPctFormatted {
  text: string;
  glyph: '▲' | '▼' | '•';
  dir: 'up' | 'down' | 'flat';
}

export function formatSignedPct(pct: number | null | undefined): SignedPctFormatted {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) {
    return { text: '--', glyph: '•', dir: 'flat' };
  }
  if (pct > 0.0005) {
    return { text: `▲ +${pct.toFixed(2)}%`, glyph: '▲', dir: 'up' };
  }
  if (pct < -0.0005) {
    return { text: `▼ ${pct.toFixed(2)}%`, glyph: '▼', dir: 'down' };
  }
  return { text: '• 0.00%', glyph: '•', dir: 'flat' };
}

export function formatCompactNumber(value: number | null | undefined, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '--';
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}
