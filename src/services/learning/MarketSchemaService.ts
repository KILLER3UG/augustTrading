/**
 * One short file per coin with the facts a model would otherwise guess: price and size steps, funding times, sessions,
 * regime words, and what made past trades on this coin lose. August writes the files; the model reads them first.
 */

import { LoggedTrade, TradeOutcome, type MemoryFile } from '../../types';
import { baseOf } from '../../utils/symbol';
import { upsertHarnessFileUnlocked } from './notebook/notebookFiles';
import { findFolderByName, getMemoryFiles } from './notebook/notebookState';
import { withNotebookWriteLock } from './notebook/saveNotebook';
import { fetchFundingRateHistory, fetchMarkIndex, fetchSymbolUnits } from '../analysis/MarketDataService';

export const MARKET_SCHEMA_FOLDER = 'market-schema';

/** The size limit of a file. The fact lines always stay; the oldest traps go first. */
export const MARKET_SCHEMA_FILE_MAX_CHARS = 900;
/** How much of a file the model gets. It shares its room with the skill, the rules and the diary. */
export const MARKET_SCHEMA_MAX_CHARS = 420;
/** A trap is written only after this many real losses of its kind. */
const SCHEMA_TRAP_MIN_COUNT = 2;
export const SCHEMA_TRAP_MAX_LINES = 2;

export const SESSION_OVERLAP_LINE =
    'sessions: Asia 00–08 · London 07–16 · NY 13–22 UTC; 13–16 overlap = peak liquidity';

/** The same limits as the chart uses (`regimeCore › regimeRead`), so that a word means the same in both. */
export const REGIME_CONVENTION_LINE =
    'regime: ADX14 ≥25 + ER≥0.35 trend · ≤20 range · else neutral; vol ATR14/BBW pct ≥80 high · ≤20 compressed';

interface SchemaTrap {
    line: string;
    /** Real losses of this kind. */
    count: number;
}

interface MarketSchemaFacts {
    tickSize?: number | null;
    stepSize?: number | null;
    baseAsset?: string;
    quoteAsset?: string;
    /** Without it, the file states the usual 8 hours and says that it was not measured. */
    fundingIntervalHours?: number | null;
    fundingMeasured?: boolean;
    /** "HH:MM UTC" */
    nextFundingUtc?: string | null;
    /** Without it, the traps in the saved file stay. */
    traps?: SchemaTrap[];
}

/** 0.00001 and not 1e-5, which a model may misread. */
const fmtStep = (v: number): string => v.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');

const cleanName = (text: string): string => (text || '').replace(/[^A-Za-z0-9_-]/g, '');

/** Where the full story of a coin is. */
const trapPointer = (coin: string): string => `trader-diary/${coin}.md`;

const unitsLine = ({ tickSize, stepSize, quoteAsset, baseAsset }: MarketSchemaFacts, coin: string): string => {
    if (typeof tickSize !== 'number' || !(tickSize > 0)) {
        return 'units: unverified — exchangeInfo unreachable; confirm tick/step before sizing';
    }
    const step = typeof stepSize === 'number' && stepSize > 0 ? ` · step ${fmtStep(stepSize)} ${baseAsset ?? coin}` : '';
    return `units: tick ${fmtStep(tickSize)} ${quoteAsset ?? 'USDT'}${step}`;
};

const fundingLine = ({ fundingIntervalHours: hours, fundingMeasured, nextFundingUtc }: MarketSchemaFacts): string => {
    const interval = typeof hours === 'number' && hours > 0
        ? `${fmtStep(hours)}h${fundingMeasured ? ' (measured)' : ' (convention)'}`
        : '8h (convention, unmeasured)';
    return `funding: every ${interval}${nextFundingUtc ? ` · next ${nextFundingUtc}` : ''}`;
};

/** The text of a coin's file. */
export const buildMarketSchemaContent = (coin: string, facts: MarketSchemaFacts): string => {
    const cleanCoin = cleanName(coin) || 'GENERAL';
    const fixed = [
        `# ${cleanCoin} — market schema (auto-maintained)`,
        `> Index for LOAD: units, funding, sessions, regime conventions. Detail behind pointers: ${trapPointer(cleanCoin)}, get_trade_log ${cleanCoin}.`,
        `- ${unitsLine(facts, cleanCoin)}`,
        `- ${fundingLine(facts)}`,
        `- ${SESSION_OVERLAP_LINE}`,
        `- ${REGIME_CONVENTION_LINE}`,
    ];
    const traps = (facts.traps ?? [])
        .slice(0, SCHEMA_TRAP_MAX_LINES)
        .map(t => `- trap: ${t.line} ×${t.count} → detail: ${trapPointer(cleanCoin)}`);
    const text = (): string => [...fixed, ...traps].join('\n');
    while (text().length > MARKET_SCHEMA_FILE_MAX_CHARS && traps.length > 0) traps.shift();
    return text();
};

/** "btc" also finds "BTCUSDT.md". */
export const findMarketSchemaFile = (coin: string): MemoryFile | undefined => {
    const wanted = cleanName(coin).toUpperCase();
    const folder = wanted ? findFolderByName(MARKET_SCHEMA_FOLDER) : undefined;
    if (!folder) return undefined;
    const files = getMemoryFiles().files
        .filter(f => f.folderId === folder.id)
        .map(file => ({ file, name: cleanName(file.name.replace(/\.md$/i, '')).toUpperCase() }));
    const match = files.find(f => f.name === wanted)
        ?? files.find(f => f.name === `${wanted}USDT`)
        ?? files.find(f => f.name.startsWith(wanted));
    return match?.file;
};

/** Empty when the coin has no file or the trader turned it off. */
export const readMarketSchema = (coin: string): string => {
    const file = findMarketSchemaFile(coin);
    return !file || file.enabled === false ? '' : (file.content ?? '');
};

/** Reads the traps back out of the saved file. */
const existingTraps = (coin: string): SchemaTrap[] =>
    readMarketSchema(coin).split('\n').flatMap(line => {
        const m = line.match(/^- trap: (.+) ×(\d+) → detail:/);
        return m ? [{ line: m[1], count: Number(m[2]) }] : [];
    });

/** Without `facts.traps`, the traps in the saved file stay. */
export const syncMarketSchema = (coin: string, facts: MarketSchemaFacts, username: string): Promise<void> =>
    withNotebookWriteLock(async () => {
        const folder = findFolderByName(MARKET_SCHEMA_FOLDER);
        if (!folder) return;
        const cleanCoin = cleanName(coin) || 'GENERAL';
        const content = buildMarketSchemaContent(cleanCoin, { ...facts, traps: facts.traps ?? existingTraps(cleanCoin) });
        await upsertHarnessFileUnlocked(folder, `${cleanCoin}.md`, content, username);
    });

const HOUR_MS = 3_600_000;

/** The most common time between two payments, in hours. Undefined when there are too few to tell. */
const fundingInterval = (times: readonly number[]): number | undefined => {
    const gaps = times.slice(1).map((t, i) => (t - times[i]) / HOUR_MS).filter(h => h > 0 && h <= 24).map(h => Math.round(h * 10) / 10);
    if (times.length < 3 || gaps.length < 2) return undefined;
    const counts = new Map<number, number>();
    for (const gap of gaps) counts.set(gap, (counts.get(gap) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0][0];
};

const utcClock = (time: number): string => `${new Date(time).toISOString().slice(11, 16)} UTC`;

/** What the exchange says about the coin now. A fact that cannot be read is left out. Never throws. */
export const collectMarketSchemaFacts = async (coin: string): Promise<MarketSchemaFacts> => {
    const facts: MarketSchemaFacts = {};
    try {
        const units = await fetchSymbolUnits(coin);
        if (units) {
            const { tickSize, stepSize, baseAsset, quoteAsset } = units;
            Object.assign(facts, { tickSize, stepSize, baseAsset, quoteAsset });
        }
    } catch { /* the file says that the units are not verified */ }
    try {
        const interval = fundingInterval((await fetchFundingRateHistory(coin, 8)).map(h => h.t));
        if (interval !== undefined) Object.assign(facts, { fundingIntervalHours: interval, fundingMeasured: true });
    } catch { /* the file states the usual 8 hours */ }
    try {
        const mark = await fetchMarkIndex(coin);
        if (mark.available && mark.nextFundingTime > 0) facts.nextFundingUtc = utcClock(mark.nextFundingTime);
    } catch { /* the file names no next payment */ }
    return facts;
};

/** Words for a market without a trend, from the chart and from old journal rows. */
const RANGE_REGIME_WORDS = new Set(['range', 'ranging', 'compressed', 'compression', 'neutral']);
/** The price went against the trade by almost the whole risk, in R. */
const FULL_ADVERSE_R = 0.9;

/**
 * What made real trades on this coin lose, when it could be seen at entry. Paper trades teach about the paper fills, not
 * the market, so they do not count.
 */
export const learnedSchemaTraps = (coin: string, trades: LoggedTrade[]): SchemaTrap[] => {
    const base = baseOf(coin || '');
    if (!base) return [];
    const records = (trades ?? []).flatMap(t => {
        const name = t.analysis?.coinName;
        const counts = t.simulated !== true && t.outcome === TradeOutcome.LOSS && typeof name === 'string' && baseOf(name) === base;
        return counts && t.resolutionRecord ? [t.resolutionRecord] : [];
    });
    const sweptStops = records.filter(r => r.slHitThenReversedToTp === true).length;
    const rangeLosses = records.filter(r =>
        RANGE_REGIME_WORDS.has((r.regimeAtEntry ?? '').toLowerCase().trim())
        && typeof r.maeR === 'number' && Math.abs(r.maeR) >= FULL_ADVERSE_R).length;
    return [
        { line: 'stop swept before the target — it sat inside the setup\'s noise; give room beyond the swept liquidity', count: sweptStops },
        { line: 'losses entered in range/compression with ≥0.9R adverse excursion — the regime read named the noise the stop sat in', count: rangeLosses },
    ].filter(trap => trap.count >= SCHEMA_TRAP_MIN_COUNT).slice(0, SCHEMA_TRAP_MAX_LINES);
};
