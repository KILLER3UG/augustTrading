import { KLINE_INTERVALS_5M_TO_1D } from '../../../../utils/chartIntervals';
import { dataUnavailable } from '../../../../utils/harnessMarks';
import { skillFormatIssues } from '../../../../utils/skillFrontmatter';
import { listSkillFiles } from '../../../learning/skills/skillFiles';
import { bestSetupsToMarkdown, rankBestSetups } from '../../../trade/bestSetups';
import { fetchKlinesTagged, spotMirrorSourceNote } from '../../KlineService';
import { asString, asSymbol, importMarketTools, resolvedSymbolField } from '../internal';
import type { DeskToolHandlers } from '../types';

/** Searches for setups, over one coin or the whole market. */
export const setupScanTools: DeskToolHandlers = {
    async scan_setups(call, context, fallback) {
        // Also names the skills that match each setup found.
        const sym = asSymbol(call.arguments.symbol, fallback);
        const ivl = asString(call.arguments.interval) || context.chartInterval || '15m';
        const tagged = await fetchKlinesTagged(sym, ivl, 60);
        const klines = tagged.candles;
        if (klines.length < 25) {
            return { content: dataUnavailable('scan_setups', `not enough candles returned for ${sym} ${ivl}`, 'The source failed; do not infer an empty tape') };
        }
        const scanSourceNote = spotMirrorSourceNote(tagged.source);
        const { scanSetups } = await import('../../../trade/setupScan');
        const setups = scanSetups(klines.map(k => ({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume })));
        let skillIndex: Array<{ slug: string; description?: string; enabled: boolean }> = [];
        try {
            skillIndex = listSkillFiles()
                .filter(s => s.file.enabled)
                // Skip badly formatted skills: the model may not apply them.
                .filter(s => skillFormatIssues(s.file.content).length === 0)
                .map(s => ({ slug: s.slug, description: s.description, enabled: true }));
        } catch { /* skill cross-ref is best-effort */ }
        if (setups.length === 0) {
            return { content: `SETUP SCAN ${sym} ${ivl} — nothing live in the last 5 bars. No breakout, pin, inside-bar resolution, gap, divergence, band play, pullback or failed break is currently triggered. Do not invent a setup.` };
        }
        const content = [
            `SETUP SCAN ${sym} ${ivl} — ${setups.length} live setup${setups.length === 1 ? '' : 's'} (trigger within the last 5 bars):`,
            ...(scanSourceNote ? [scanSourceNote] : []),
            ...setups.map(s => {
                const kw = s.keywords.map(k => k.toLowerCase());
                const matched = skillIndex.filter(sk => {
                    const hay = `${sk.slug} ${sk.description ?? ''}`.toLowerCase();
                    return kw.some(k => hay.includes(k));
                }).slice(0, 3);
                return `- ${s.title} [${s.side.toUpperCase()}] (${s.barsAgo === 0 ? 'current bar' : `${s.barsAgo} bars ago`}) — ${s.evidence.join('; ')}${matched.length > 0 ? ` | skills: ${matched.map(m => m.slug).join(', ')}` : ''}`;
            }),
            'Treat these as CODE-detected conditions with evidence, not advice — confirm against the packet and levels before acting.',
        ].join('\n');
        return { content };
    },

    async scan_playbooks(call, _context, fallback) {
        const content = await (await importMarketTools()).runPlaybooksTool(
            asSymbol(call.arguments.symbol, fallback),
            (['15m', '1h', '4h'].includes(String(call.arguments.interval)) ? String(call.arguments.interval) : '1h'),
        );
        return { content };
    },

    async setup_replay(call, context, fallback) {
        const tfArg = asString(call.arguments.interval) || context.chartInterval || '1h';
        const dirRaw = asString(call.arguments.direction);
        const dirArg = dirRaw === 'Long' || dirRaw === 'Short' || dirRaw === 'both' ? dirRaw : 'both';
        const res = await (await importMarketTools()).runSetupReplayTool(
            asSymbol(call.arguments.symbol, fallback),
            KLINE_INTERVALS_5M_TO_1D.includes(tfArg as never) ? tfArg : '1h',
            {
                setup: asString(call.arguments.setup),
                direction: dirArg,
                ...(typeof call.arguments.lookbackBars === 'number' ? { lookbackBars: call.arguments.lookbackBars } : {}),
                ...(typeof call.arguments.stopAtrMult === 'number' ? { stopAtrMult: call.arguments.stopAtrMult } : {}),
                ...(typeof call.arguments.targetR === 'number' ? { targetR: call.arguments.targetR } : {}),
                ...(typeof call.arguments.maxHoldBars === 'number' ? { maxHoldBars: call.arguments.maxHoldBars } : {}),
            },
        );
        if (!res.ok) {
            return { toolCallId: call.id, name: call.name, ok: false, content: res.content, ...resolvedSymbolField(call, fallback) };
        }
        return { content: res.content };
    },

    async scan_confluence(call, context) {
        // Up to 8 coins on 3 timeframes, at most 4 requests at a time so that the exchange doesn't refuse them.
        const { normalizeScanInput, scanPairs, mapPool, rankConfluenceRows, buildConfluenceSummary } = await import('../../confluenceScanCore');
        const norm = normalizeScanInput(call.arguments.symbols, call.arguments.timeframes, context.chartInterval ?? null);
        if (norm.error) {
            return { content: `scan_confluence rejected: ${norm.error}` };
        }
        const { scanSetups } = await import('../../../trade/setupScan');
        const { trendBias } = await import('../../../trade/regime');
        const pairs = scanPairs(norm.symbols, norm.timeframes);
        const pairRows = await mapPool(pairs, 4, async ({ symbol, tf }) => {
            try {
                const tagged = await fetchKlinesTagged(symbol, tf, 60);
                const klines = tagged.candles;
                if (klines.length < 25) {
                    return { symbol, tf, ok: false, bias: null, setups: [], error: `not enough candles for ${symbol} ${tf}` };
                }
                const bias = trendBias(klines.map(k => k.close));
                const setups = scanSetups(klines.map(k => ({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume })))
                    .slice(0, 3)
                    .map(s => ({ title: s.title, side: s.side as 'long' | 'short' }));
                return { symbol, tf, ok: true, bias, setups };
            } catch (e) {
                return { symbol, tf, ok: false, bias: null, setups: [], error: `${symbol} ${tf}: ${e instanceof Error ? e.message : String(e)}` };
            }
        });
        const rows = rankConfluenceRows(pairRows);
        return { content: buildConfluenceSummary(rows) };
    },

    async scout_market(call) {
        const { formatScoutToolPayload, runMarketScout } = await import('../../../trade/scoutMarket');
        const syms = Array.isArray(call.arguments.symbols)
            ? call.arguments.symbols.filter((x): x is string => typeof x === 'string')
            : undefined;
        const tfs = Array.isArray(call.arguments.intervals)
            ? call.arguments.intervals.filter((x): x is string => typeof x === 'string' && KLINE_INTERVALS_5M_TO_1D.includes(x as never))
            : undefined;
        const focusArg = asString(call.arguments.focus) || undefined;
        const res = await runMarketScout({
            ...(syms && syms.length > 0 ? { symbols: syms } : {}),
            ...(tfs && tfs.length > 0 ? { intervals: tfs } : {}),
            ...(focusArg ? { focus: focusArg } : {}),
        });
        return { content: formatScoutToolPayload(res) };
    },

    async run_screener(call, context) {
        // `top` is how many rows come back. Sorted by volume those are the only coins to read. Any other order or filter
        // needs the whole market first.
        const rawTop = Number(call.arguments.top);
        const top = Math.min(Math.max(Number.isFinite(rawTop) ? rawTop : 15, 5), 30);
        const setupsOnly = call.arguments.setupsOnly === true;
        const sort = asString(call.arguments.sort) || 'volume';
        const { runScreenerWithStatus, scanWholeMarket, screenerToMarkdown } = await import('../../../trade/screener');
        const scan = setupsOnly || sort !== 'volume'
            ? await scanWholeMarket(context.trades || [])
            : await runScreenerWithStatus({ limit: top, urgent: true, trades: context.trades || [], signal: context.signal });
        if (scan.universeFailed) {
            // No answer from the exchange must not look like "no setups".
            return { content: 'SCREENER: the futures feed did not answer for enough coins. This is UNKNOWN, not "no setups match". Say so; optionally retry once.' };
        }
        let rows = scan.rows;
        if (setupsOnly) rows = rows.filter(r => r.setups.length > 0);
        if (sort === 'movers') rows = [...rows].sort((a, b) => Math.abs(b.change24h) - Math.abs(a.change24h));
        else if (sort === 'setups') rows = [...rows].sort((a, b) => b.setups.length - a.setups.length);
        return { content: screenerToMarkdown(rows.slice(0, top), { scanned: scan.rows.length, matched: rows.length }) };
    },

    async find_best_setups(call, context) {
        let content: string;
        // Uses the same score as the "Best setups" order in the app's screener.
        const rawTop = Number(call.arguments.top);
        const top = Number.isFinite(rawTop) ? Math.max(Math.round(rawTop), 10) : null;
        const rawLimit = Number(call.arguments.limit);
        const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.round(rawLimit) : 8, 1), 20);
        const rawMin = Number(call.arguments.minScore);
        const minScore = Math.min(Math.max(Number.isFinite(rawMin) ? Math.round(rawMin) : 3, 0), 30);
        const sideArg = asString(call.arguments.direction, 'any').toLowerCase();
        const side: 'any' | 'long' | 'short' = sideArg === 'long' || sideArg === 'short' ? sideArg : 'any';
        const interval = '15m';
        const { runScreenerWithStatus, scanWholeMarket } = await import('../../../trade/screener');
        const scan = top === null ? await scanWholeMarket(context.trades || [], interval) : await runScreenerWithStatus({
            limit: top, interval, urgent: true, trades: context.trades || [], signal: context.signal,
        });
        if (scan.universeFailed) {
            return { content: dataUnavailable('find_best_setups',
                'the futures feed did not answer for enough coins; UNKNOWN, not "no setups"',
                'Say the screen is blind and name no candidate; optionally retry once') };
        }
        content = bestSetupsToMarkdown(
            rankBestSetups(scan.rows, { limit, minScore, direction: side }),
            { interval, minScore },
        );
        // Whether higher scores have meant better moves so far, so that the model doesn't trust the number alone.
        try {
            const { readCandidates, candidateScorecard, candidateScorecardLine } = await import('../../../signals/candidateLog');
            const rows = readCandidates();
            if (rows.length > 0) content = `${content}\n\n${candidateScorecardLine(candidateScorecard(rows))}`;
        } catch { /* the record is context; a read failure leaves the ranking as is */ }
        return { content };
    },

    async project_future_price(call, context, fallback) {
        let content: string;
        // A price range for the next bars from the average true range (ATR). No model is asked.
        const sym = asSymbol(call.arguments.symbol, fallback);
        const ivl = asString(call.arguments.interval) || context.chartInterval || '15m';
        const rawH = Number(call.arguments.horizon_bars);
        const horizon = Math.min(Math.max(Number.isFinite(rawH) ? Math.round(rawH) : 24, 1), 96);
        const tagged = await fetchKlinesTagged(sym, ivl, 300);
        const klines = tagged.candles;
        if (klines.length === 0) {
            return { content: dataUnavailable('project_future_price', `not enough candles returned for ${sym} ${ivl}`, 'The source failed; do not infer a flat market') };
        }
        const { projectPrices, projectionToMarkdown } = await import('../../../trade/priceProjection');
        try {
            const projectionNote = spotMirrorSourceNote(tagged.source);
            content = projectionToMarkdown(sym, ivl, projectPrices(
                klines.map(k => ({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close })),
                horizon,
            ));
            if (projectionNote) content = `${projectionNote}\n\n${content}`;
        } catch (err) {
            content = dataUnavailable('project_future_price', `${err instanceof Error ? err.message : String(err)}`, 'The source failed; do not invent paths');
        }
        return { content };
    },
};
