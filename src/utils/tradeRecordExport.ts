/**
 * tradeRecordExport — the trade records as files: a CSV with one row per trade
 * for a spreadsheet, and a Markdown document with one section per trade to read.
 */
import { resultSoFarLabel, signedPct, signedR, signedUsd } from '../services/paper/paperReadout';
import { MIN_TRADES_TO_JUDGE, NOT_RECORDED, strategyScores, type TradeRecord } from '../services/journal/tradeRecords';
import type { PostHocField } from '../services/paper/paperNotes';
import { fmtChartPrice } from './axisPriceFormat';
import { csvCell, downloadBlob } from './reportExport';
import { display } from './symbol';
import { phtDayKey, phtDayYear, phtFullStamp } from './timezone';

export const resultLabel = (r: Pick<TradeRecord, 'result' | 'stillOpen'>): string =>
    (r.result === 'open' ? 'Still open' : resultSoFarLabel(r.result, r.stillOpen));
export const sideLabel = (r: Pick<TradeRecord, 'side'>): string => (r.side === 'long' ? 'Long' : 'Short');
export const priceOr = (n: number | null): string => (n === null ? NOT_RECORDED : fmtChartPrice(n));
export const usdOr = (n: number | null): string => (n === null ? NOT_RECORDED : signedUsd(n));
const stamp = (ms: number): string => `${phtDayYear(ms)}, ${phtFullStamp(ms).split(' ').pop()} PHT`;

export const heldFor = (r: Pick<TradeRecord, 'openedAt' | 'closedAt'>, now = Date.now()): string => {
    const minutes = Math.round(((r.closedAt ?? now) - r.openedAt) / 60_000);
    if (minutes < 1) return 'Under 1m';
    const days = Math.floor(minutes / 1_440);
    const hours = Math.floor((minutes % 1_440) / 60);
    return [days && `${days}d`, hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(' ');
};

/** Text that a spreadsheet would run as a formula is kept as literal text. */
const safeCsvText = (value: string | null): string => {
    const raw = value === null ? NOT_RECORDED : value;
    return /^\s*[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
};
const num = (n: number | null, digits: number): string => (n === null ? '' : String(Number(n.toFixed(digits))));

const withPostHocTag = (r: Pick<TradeRecord, 'postHocFields'>, field: PostHocField, value: string | null): string | null => {
    if (value === null) return null;
    return r.postHocFields.includes(field) ? `${value} (added after close)` : value;
};

const safeCsvOptional = (value: string | null | undefined): string => {
    if (!value) return '';
    return /^\s*[=+\-@\t\r]/.test(value) ? `'${value}` : value;
};

export const tradeRecordsCsv = (records: readonly TradeRecord[]): string => {
    const header = [
        'Trade', 'Result', 'Coin', 'Side', 'Strategy', 'Timeframe', 'Account', 'Opened by', 'Order', 'Opened (PHT)', 'Closed (PHT)', 'Held',
        'Entry', 'Average exit', 'Stop', 'Targets', 'Leverage', 'Size (coins)', 'Risk (USD)', 'Gross (USD)', 'Fees (USD)', 'Funding (USD)',
        'Net (USD)', 'Net (R)', 'Return on margin (%)', 'Best move (R)', 'Worst move (R)',
        'Why this trade', 'Evidence', 'Cancel if', 'Plan changes', 'Exits', 'How it ended', 'Lesson',
        'Entry RSI14', 'Entry ADX', 'Entry RVOL', 'Entry Stop (ATR)', 'Entry EMA Stack', 'Entry CVD', 'Entry HTF Aligned', 'Exit RSI14', 'Pattern tags', 'Why it won/lost',
    ];
    const rows = records.map(r => {
        const ei = r.indicatorsAtEntry;
        const xi = r.indicatorsAtExit;
        return [
            r.number,
            resultLabel(r),
            safeCsvText(r.coin),
            sideLabel(r),
            safeCsvText(withPostHocTag(r, 'strategy', r.strategy)),
            safeCsvText(withPostHocTag(r, 'timeframe', r.timeframe)),
            r.kind === 'paper' ? 'Paper' : 'Real',
            safeCsvText(r.openedBy),
            r.orderType ?? NOT_RECORDED,
            stamp(r.openedAt),
            r.closedAt === null ? '' : stamp(r.closedAt),
            heldFor(r),
            num(r.entry, 8), num(r.exit, 8), num(r.stop, 8), r.targets.map(t => num(t, 8)).join(' / '), num(r.leverage, 2), num(r.qty, 8),
            num(r.riskUsd, 2), num(r.grossUsd, 2), num(r.feesUsd, 2), num(r.fundingUsd, 2), num(r.netUsd, 2), num(r.netR, 2),
            num(r.returnOnMarginPct, 2), num(r.bestR, 2), num(r.worstR, 2),
            safeCsvText(withPostHocTag(r, 'thesis', r.why)),
            safeCsvText(withPostHocTag(r, 'evidence', r.evidence)),
            safeCsvText(withPostHocTag(r, 'cancelIf', r.cancelIf)),
            safeCsvText(r.changes.map(c => `${stamp(c.at)}: stop ${num(c.stopLoss, 8)}, targets ${c.takeProfits.map(t => num(t, 8)).join(' / ')}`).join('; ')),
            safeCsvText(r.exits.map(e => `${stamp(e.at)}: ${e.reason} at ${num(e.price, 8)}, net ${num(e.netUsd, 2)}`).join('; ')),
            safeCsvText(r.story),
            safeCsvText(r.lesson),
            num(ei?.rsi14 ?? null, 1), num(ei?.adx ?? null, 1), num(ei?.rvol ?? null, 2), num(ei?.stopInAtr ?? null, 2),
            safeCsvOptional(ei?.emaStack), safeCsvOptional(ei?.cvdTrend),
            ei?.htfAlignedWithSide === undefined ? '' : (ei.htfAlignedWithSide ? 'yes' : 'no'),
            num(xi?.rsi14 ?? null, 1),
            safeCsvOptional(r.attribution?.patternTags.join('; ')),
            safeCsvOptional(r.attribution?.summary),
        ];
    });
    // The BOM tells Excel the file is UTF-8.
    return `\uFEFF${[header, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n')}`;
};

const cell = (value: string): string => value.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
const table = (head: string[], rows: string[][]): string[] => [
    `| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map(row => `| ${row.map(cell).join(' | ')} |`), '',
];
/** Saved words are quoted, so a "#" inside them cannot become a heading. */
const words = (title: string, value: string | null): string[] => [
    `**${title}**`, '', ...(value ?? NOT_RECORDED).split('\n').map(line => `> ${line}`), '',
];

const section = (r: TradeRecord): string[] => [
    `## Trade ${r.number}: ${display(r.coin)} ${sideLabel(r).toLowerCase()} · ${resultLabel(r)}${r.netUsd === null ? '' : ` ${signedUsd(r.netUsd)}`}`, '',
    ...table(['Detail', 'Value'], [
        ['Strategy', withPostHocTag(r, 'strategy', r.strategy) ?? NOT_RECORDED],
        ['Timeframe', withPostHocTag(r, 'timeframe', r.timeframe) ?? NOT_RECORDED],
        ['Account', r.kind === 'paper' ? 'Paper' : 'Real'],
        ['Opened by', r.openedBy ?? NOT_RECORDED],
        ['Opened', `${stamp(r.openedAt)}${r.orderType ? ` (${r.orderType} order)` : ''}`],
        ['Closed', r.closedAt === null ? 'Still open' : stamp(r.closedAt)],
        ['Held for', heldFor(r)],
        ['Entry', priceOr(r.entry)],
        ['Average exit', r.exit === null ? '—' : fmtChartPrice(r.exit)],
        ['Stop', priceOr(r.stop)],
        ['Targets', r.targets.map(fmtChartPrice).join(' / ') || NOT_RECORDED],
        ['Size', `${r.qty === null ? NOT_RECORDED : num(r.qty, 6)}${r.leverage === null ? '' : `, ${r.leverage}x`}`],
        ['Money at risk', r.riskUsd === null ? NOT_RECORDED : `$${r.riskUsd.toFixed(2)}`],
        [r.stillOpen ? 'Banked so far' : 'Net result', r.netUsd === null ? '—' : `${signedUsd(r.netUsd)} · ${signedR(r.netR)} · ${signedPct(r.returnOnMarginPct)} on margin`],
        ['Before costs', usdOr(r.grossUsd)],
        ['Fees and funding', r.feesUsd === null ? NOT_RECORDED : `$${r.feesUsd.toFixed(2)} fees, ${signedUsd(-(r.fundingUsd ?? 0))} funding`],
        ['Best and worst point', r.bestR === null || r.worstR === null ? NOT_RECORDED : `${signedR(r.bestR)} / ${signedR(-r.worstR)}${r.movePartial ? ' (complete bars only)' : ''}`],
    ]),
    ...words(r.postHocFields.includes('thesis') ? 'Why this trade (added after close)' : 'Why this trade', r.why),
    ...words(r.postHocFields.includes('evidence') ? 'Evidence (added after close)' : 'Evidence', r.evidence),
    ...words(r.postHocFields.includes('cancelIf') ? 'Cancel if (added after close)' : 'Cancel if', r.cancelIf),
    ...(r.changes.length > 0 ? ['**Plan changes**', '', ...table(['When', 'Stop', 'Targets'],
        r.changes.map(c => [stamp(c.at), fmtChartPrice(c.stopLoss), c.takeProfits.map(fmtChartPrice).join(' / ') || '—']))] : []),
    ...(r.exits.length > 0 ? ['**Exits**', '', ...table(['When', 'How', 'Price', 'Size', 'Net', 'R'],
        r.exits.map(e => [stamp(e.at), e.reason, fmtChartPrice(e.price), num(e.qty, 6), signedUsd(e.netUsd), signedR(e.r)]))] : []),
    ...words('How it ended', r.story),
    ...(r.attribution ? words('Indicator patterns (why it won/lost)', `${r.attribution.summary}${r.attribution.patternTags.length > 0 ? `\nTags: ${r.attribution.patternTags.join(', ')}` : ''}`) : []),
    ...words('Lesson', r.lesson),
];

export const tradeRecordsMarkdown = (records: readonly TradeRecord[], now = Date.now()): string => {
    const counted = records.filter(r => r.result !== 'open');
    const finished = records.filter(r => !r.stillOpen);
    const open = records.filter(r => r.stillOpen);
    const partly = counted.length - finished.length;
    const net = counted.reduce((total, r) => total + (r.netUsd ?? 0), 0);
    const count = (result: TradeRecord['result']): number => counted.filter(r => r.result === result).length;
    return [
        '# August trade records', '',
        `_Exported ${stamp(now)}_`, '',
        `${finished.length} finished ${finished.length === 1 ? 'trade' : 'trades'}${partly > 0 ? ` and ${partly} partly closed` : ''}: ${count('win')} won, ${count('loss')} lost${count('even') ? `, ${count('even')} break-even` : ''}. Net ${signedUsd(net)}. ${open.length} still open.`, '',
        ...(counted.length > 0 ? ['## By strategy', '', ...table(['Strategy', 'Trades', 'Won', 'Lost', 'Even', 'Net', 'Average R', 'Note'],
            strategyScores(records).map(s => [
                s.strategy, String(s.trades), String(s.wins), String(s.losses), String(s.evens),
                signedUsd(s.netUsd), signedR(s.averageR),
                s.trades < MIN_TRADES_TO_JUDGE ? 'Too few trades to judge' : '',
            ]))] : []),
        '## All trades', '',
        ...table(['Trade', 'Opened', 'Coin', 'Side', 'Strategy', 'Result', 'Net', 'R'], records.map(r => [
            String(r.number), stamp(r.openedAt), display(r.coin), sideLabel(r),
            withPostHocTag(r, 'strategy', r.strategy) ?? NOT_RECORDED, resultLabel(r),
            r.netUsd === null ? '—' : signedUsd(r.netUsd), signedR(r.netR),
        ])),
        ...finished.flatMap(section),
        ...open.flatMap(section),
    ].join('\n');
};

export const exportTradeRecordsCsv = (records: readonly TradeRecord[]): void =>
    downloadBlob(tradeRecordsCsv(records), `august-trade-records-${phtDayKey()}.csv`, 'text/csv;charset=utf-8;');
export const exportTradeRecordsMarkdown = (records: readonly TradeRecord[]): void =>
    downloadBlob(tradeRecordsMarkdown(records), `august-trade-records-${phtDayKey()}.md`, 'text/markdown;charset=utf-8;');
