/**
 * csvFillImportCore — parse public exchange fill exports into real journal
 * rows, offline and deterministically.
 *
 * No exchange keys, no network, no DOM/storage: the trader exports a CSV from
 * the venue and this module turns closed fills into `LoggedTrade` rows. Opening
 * fills with zero realized PnL are counted, not stored as fake breakevens. A
 * deterministic fingerprint makes re-importing an overlapping export idempotent.
 */

import type { LoggedTrade } from '../../types/trade';
import type { TradeAnalysis } from '../../types/analysis';
import { TradeOutcome } from '../../types/enums';

export type CsvVenue = 'binance' | 'bybit' | 'okx' | 'hyperliquid' | 'generic';
export type CsvImportFormat = CsvVenue | 'unknown';

export interface CsvImportError {
    line: number;
    reason: string;
}

export interface CsvImportResult {
    detectedFormat: CsvImportFormat;
    rows: LoggedTrade[];
    skippedZeroPnlOpenings: number;
    duplicateCount: number;
    errors: CsvImportError[];
}

export const CSV_MAX_BYTES = 5 * 1024 * 1024;
export const CSV_MAX_ROWS = 5_000;

const asHeader = (value: string): string =>
    value.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/\s+/g, ' ');

const numberFrom = (raw: string | undefined): number | null => {
    if (raw === undefined) return null;
    const text = raw.trim();
    if (!text) return null;
    const paren = /^\((.*)\)$/.exec(text);
    const cleaned = (paren ? `-${paren[1]}` : text)
        .replace(/[$,\s%]/g, '')
        .replace(/^\+/, '');
    const value = Number(cleaned);
    return Number.isFinite(value) ? value : null;
};

const normalizeSymbol = (raw: string): string => {
    let text = raw.trim().toUpperCase().replace(/[/_]/g, '-');
    text = text.replace(/-?(PERP|SWAP)$/g, '');
    text = text.replace(/-/g, '');
    if (/^[A-Z0-9]{2,15}$/.test(text) && !/(USDT|USDC|USD)$/.test(text)) text = `${text}USDT`;
    return text;
};

const normalizeDirection = (raw: string): 'Long' | 'Short' | null => {
    const text = raw.trim().toLowerCase().replace(/\s+/g, ' ');
    // Hyperliquid / OKX / Bybit export the position TRANSITION, not a side:
    // "Close Long" closes a long, "Long > Short" flips one. Both are reads of
    // a long position, so both map to Long — the same as the plain labels.
    if (text === 'close long' || text === 'open long' || text === 'long > short') return 'Long';
    if (text === 'close short' || text === 'open short' || text === 'short > long') return 'Short';
    if (text === 'buy' || text === 'long' || text === 'b' || text === 'l') return 'Long';
    if (text === 'sell' || text === 'short' || text === 's') return 'Short';
    return null;
};

const parseTimestamp = (raw: string): string | null => {
    const text = raw.trim();
    if (!text) return null;
    if (/^\d{10,13}$/.test(text)) {
        const value = Number(text);
        const ms = text.length === 13 ? value : value * 1000;
        const date = new Date(ms);
        return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    }
    const withT = text.includes('T') ? text : text.replace(' ', 'T');
    const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/.test(withT) ? withT : `${withT}Z`;
    let ms = Date.parse(zoned);
    if (!Number.isFinite(ms)) ms = Date.parse(text);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

const fnv1a = (text: string): string => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
};

interface ParsedTable {
    headers: string[];
    rows: Array<{ cells: string[]; line: number }>;
    errors: CsvImportError[];
}

/** RFC-4180 CSV: quoted commas, escaped `""`, BOM, CRLF/LF, empty tails. */
export const parseCsvTable = (text: string): ParsedTable => {
    const errors: CsvImportError[] = [];
    const source = text.replace(/^\uFEFF/, '');
    if (source.length > CSV_MAX_BYTES) {
        return { headers: [], rows: [], errors: [{ line: 1, reason: `CSV is larger than ${CSV_MAX_BYTES} bytes` }] };
    }
    const all: Array<{ cells: string[]; line: number }> = [];
    let cells: string[] = [];
    let field = '';
    let line = 1;
    let rowStart = 1;
    let inQuotes = false;
    let quoteClosed = false;
    const commitRow = (): void => {
        cells.push(field);
        if (cells.some(cell => cell.trim() !== '')) all.push({ cells, line: rowStart });
        cells = [];
        field = '';
        quoteClosed = false;
        rowStart = line;
    };
    for (let i = 0; i < source.length; i += 1) {
        const ch = source[i];
        if (inQuotes) {
            if (ch === '"') {
                if (source[i + 1] === '"') { field += '"'; i += 1; continue; }
                inQuotes = false;
                quoteClosed = true;
                continue;
            }
            field += ch;
            if (ch === '\n') line += 1;
            continue;
        }
        if (ch === '"' && field === '' && !quoteClosed) { inQuotes = true; continue; }
        if (ch === ',') { cells.push(field); field = ''; quoteClosed = false; continue; }
        if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && source[i + 1] === '\n') i += 1;
            line += 1;
            commitRow();
            continue;
        }
        field += ch;
    }
    if (inQuotes) errors.push({ line: rowStart, reason: 'unterminated quoted field' });
    if (field !== '' || cells.length > 0) commitRow();
    if (all.length === 0) return { headers: [], rows: [], errors: [{ line: 1, reason: 'CSV is empty' }] };
    const headers = all[0].cells.map(asHeader);
    const data = all.slice(1);
    if (data.length > CSV_MAX_ROWS) {
        errors.push({ line: data[CSV_MAX_ROWS].line, reason: `CSV has more than ${CSV_MAX_ROWS} data rows` });
    }
    return { headers, rows: data.slice(0, CSV_MAX_ROWS), errors };
};

const detectFormat = (headers: readonly string[]): CsvImportFormat => {
    const has = (name: string): boolean => headers.includes(name);
    if (has('coin') && (has('closedpnl') || has('closed pnl'))) return 'hyperliquid';
    if ((has('closed p&l') || has('closed pnl')) && (has('entry price') || has('contracts'))) return 'bybit';
    if ((has('instrument') || has('instid')) && (has('realized pnl') || has('pnl') || has('fill pnl'))) return 'okx';
    if (has('symbol') && (has('realized profit') || has('realized pnl'))) return 'binance';
    if (has('symbol') && (has('pnl') || has('profit'))) return 'generic';
    return 'unknown';
};

const cellPicker = (headers: readonly string[], cells: readonly string[]) => {
    const index = new Map(headers.map((header, i) => [header, i]));
    return (...names: string[]): string | undefined => {
        for (const name of names) {
            const at = index.get(name);
            if (at !== undefined && cells[at] !== undefined && cells[at].trim() !== '') return cells[at];
        }
        return undefined;
    };
};

const buildRow = (
    format: CsvVenue,
    _line: number,
    headers: readonly string[],
    cells: readonly string[],
): { trade?: LoggedTrade; skipOpening?: boolean; error?: string } => {
    const pick = cellPicker(headers, cells);
    const symbolRaw = pick('symbol', 'instrument', 'instid', 'coin');
    // The POSITION's side wins over the fill's side: a closing SELL on a LONG
    // position is still a long trade, and reading `side` first imported it as
    // Short. Venues spell the position side as `positionSide` (lowercased to
    // `positionside`), `position side`, or Bybit's `posside`.
    const directionRaw = pick('position side', 'positionside', 'posside', 'direction', 'side', 'dir');
    const entryRaw = pick('entry price', 'avg entry price', 'avgpx', 'fill price', 'price', 'px', 'entry');
    // Explicit exit columns only. `fill price` describes whichever leg the row
    // is about, so reading it as an exit turned every single-price opening fill
    // into a closed trade at exactly its own entry.
    const exitRaw = pick('exit price', 'close price', 'avg close price', 'exit');
    const qtyRaw = pick('qty', 'quantity', 'size', 'sz', 'filled', 'fill size', 'contracts');
    const pnlRaw = pick('realized profit', 'realized pnl', 'closed p&l', 'closed pnl', 'closedpnl', 'pnl', 'profit', 'net pnl');
    const feeRaw = pick('fee', 'fees', 'commission', 'trading fee');
    const timeRaw = pick('time', 'date(utc)', 'trade time', 'create time', 'timestamp', 'date', 'updated time');
    const notes = pick('notes', 'note', 'remark');

    if (!symbolRaw) return { error: 'missing symbol' };
    if (!directionRaw) return { error: 'missing side/direction' };
    const direction = normalizeDirection(directionRaw);
    if (!direction) return { error: `unrecognized direction "${directionRaw}"` };
    if (!pnlRaw) return { error: 'missing realized PnL' };
    if (!timeRaw) return { error: 'missing timestamp' };
    const timestamp = parseTimestamp(timeRaw);
    if (!timestamp) return { error: `unrecognized timestamp "${timeRaw}"` };

    const gross = numberFrom(pnlRaw);
    if (gross === null) return { error: `unrecognized PnL "${pnlRaw}"` };
    const fee = Math.abs(numberFrom(feeRaw) ?? 0);
    const entry = numberFrom(entryRaw);
    const exit = numberFrom(exitRaw);
    const entryPrice = entry && entry > 0 ? entry : exit && exit > 0 ? exit : null;
    if (entryPrice === null) return { error: 'missing entry/fill price' };
    const exitPrice = exit && exit > 0 ? exit : entryPrice;
    const hasExit = !!exit && exit > 0;
    const qty = numberFrom(qtyRaw);

    // Opening detection reads the realized PnL BEFORE the fee: an opening fill
    // has zero realized PnL and still pays its trading fee, and subtracting
    // that fee first invented a LOSS row for every entry the trader took.
    if (gross === 0 && !hasExit) return { skipOpening: true };
    const net = Math.round((gross - fee) * 1e8) / 1e8;
    const outcome = net > 0 ? TradeOutcome.WIN : net < 0 ? TradeOutcome.LOSS : TradeOutcome.BREAKEVEN;
    const symbol = normalizeSymbol(symbolRaw);
    const fingerprint = `csv:${format}:${fnv1a([
        format, symbol, direction, timestamp, net, entryPrice, exitPrice,
    ].join('|'))}`;
    const tradeType = 'scalp';
    const analysis: TradeAnalysis = {
        coinName: symbol,
        direction,
        tradeType,
        confidence: 'Medium',
        probability: 0,
        strategy: 'Imported CSV fill',
        activeStrategies: [],
        entryPoints: [{ description: 'Imported fill', price: String(entryPrice) }],
        stopLoss: '',
        takeProfit: [{ price: String(exitPrice) }],
        marketConditions: {
            pattern: 'imported fill', candleBehavior: 'n/a', timeframeAlignment: 'n/a',
            rsi: 'n/a', macd: 'n/a', sentiment: 'n/a',
        },
        historicalCorrelation: 'imported CSV fill',
        createdAt: timestamp,
    };
    return {
        trade: {
            id: fingerprint,
            source: 'imported_csv',
            venue: format,
            analysis,
            outcome,
            timestamp,
            decidedAt: timestamp,
            outcomeResolvedAt: timestamp,
            ...(qty !== null && qty > 0 && entryPrice > 0 ? { investmentAmount: Math.round(qty * entryPrice * 1e8) / 1e8 } : {}),
            pnlAmount: net,
            simulated: false,
            ...(notes ? { postMortem: notes } : {}),
        },
    };
};

/** Rows the existing log already owns (by deterministic fingerprint). */
export const dedupeImportedTrades = (
    parsedTrades: readonly LoggedTrade[],
    existingTradeLog: readonly LoggedTrade[],
): { newRows: LoggedTrade[]; duplicateCount: number } => {
    const ids = new Set(existingTradeLog.map(t => t.id));
    // The set grows with every accepted row, so two identical rows inside the
    // SAME file collapse to one — a re-export that repeats a fill is not two
    // trades, and duplicate React keys are not a rendering detail.
    const newRows = parsedTrades.filter(t => {
        if (ids.has(t.id)) return false;
        ids.add(t.id);
        return true;
    });
    return { newRows, duplicateCount: parsedTrades.length - newRows.length };
};

/** Parse a CSV export and return a dry-run result; nothing is persisted here. */
export const parseExchangeFillsCsv = (
    text: string,
    existingTradeLog: readonly LoggedTrade[] = [],
): CsvImportResult => {
    const table = parseCsvTable(text);
    const errors = [...table.errors];
    const detectedFormat = detectFormat(table.headers);
    if (detectedFormat === 'unknown') {
        return {
            detectedFormat,
            rows: [],
            skippedZeroPnlOpenings: 0,
            duplicateCount: 0,
            errors: errors.length > 0 ? errors : [{ line: 1, reason: 'CSV headers match no supported exchange export' }],
        };
    }
    const parsed: LoggedTrade[] = [];
    let skippedZeroPnlOpenings = 0;
    for (const row of table.rows) {
        const built = buildRow(detectedFormat, row.line, table.headers, row.cells);
        if (built.error) { errors.push({ line: row.line, reason: built.error }); continue; }
        if (built.skipOpening) { skippedZeroPnlOpenings += 1; continue; }
        if (built.trade) parsed.push(built.trade);
    }
    const { newRows, duplicateCount } = dedupeImportedTrades(parsed, existingTradeLog);
    return {
        detectedFormat,
        rows: newRows,
        skippedZeroPnlOpenings,
        duplicateCount,
        errors: errors.sort((a, b) => a.line - b.line),
    };
};
