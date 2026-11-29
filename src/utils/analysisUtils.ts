/**
 * Analysis utilities.
 *
 * sanitizeTradeAnalysis is a thin wrapper over the zod-based AI boundary
 * parser in schemas/tradeAnalysis.ts (lenient coercion + semantic fixups).
 * All shape validation and business rules (direction synonyms, probability/
 * confidence coupling, price cleaning, family fallback, legacy bridging)
 * live there and are covered by tests/tradeAnalysisSchema.test.ts.
 */

import { TradeAnalysis, ConfidenceCalibration, DebateTurn } from '../types';
import { parseTradeAnalysis } from '../schemas/tradeAnalysis';
import { normalizeStrategyFamily } from '../types/strategy';
import { classifyStrategyFamily } from './strategyFamily';
import { fmtRiskReward, plannedRiskReward } from './riskReward';
import { clipNote } from './harnessMarks';
import { FAMILY_UI_DATA } from '../constants/models';
import { CLARIFICATION_MARKERS_RE, MODERATOR_RETRY_RE } from '../constants/debateMarkers';
import { escapeRegExp } from './escapeRegExp';
import { probabilityToConfidence } from './confidenceLadder';

// Shared cleaners, re-exported for consumers (autopilot, metrics).
export { cleanPriceField } from './sanitizers';

const mdCell = (value: string): string => value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

/** GFM table. Empty header labels render as a key/value sheet. */
const mdTable = (headers: string[], rows: string[][]): string => {
    if (rows.length === 0) return '';
    const head = `| ${headers.map(mdCell).join(' | ')} |`;
    const rule = `| ${headers.map(() => '---').join(' | ')} |`;
    const body = rows.map(row => `| ${headers.map((_, i) => mdCell(row[i] ?? '')).join(' | ')} |`).join('\n');
    return `${head}\n${rule}\n${body}`;
};

/**
 * Sanitize and normalize raw AI analysis output into a valid TradeAnalysis.
 * Never throws — total parse failure yields safe defaults.
 */
export const sanitizeTradeAnalysis = (raw: any): TradeAnalysis => parseTradeAnalysis(raw);

/**
 * Render an analysis object as an organized markdown trade plan — the
 * guaranteed fallback when the moderator's own markdown text (strategy)
 * is missing or came back as a parse error. Mirrors the FINAL TRADE PLAN
 * section layout (Setup / Levels / Odds / Strategy / Market Conditions /
 * Patterns / Key Levels / Dual Scenario / Invalidation / Evidence /
 * Devil's Advocate) so every parsed JSON field still reaches the chat
 * as organized markdown, never as a card.
 */
export const buildAnalysisMarkdown = (analysis: TradeAnalysis): string => {
    const lines: string[] = [];
    const push = (s: string) => lines.push(s);
    // Schema coercion fills missing fields with 'N/A' — skip those.
    const meaningful = (v?: string): boolean => !!v && v !== 'N/A' && v !== 'Analysis unavailable';

    // ── Setup ──
    const prob = typeof analysis.probability === 'number' ? ` (${analysis.probability}%)` : '';
    const setup: string[] = [
        `Coin: **${analysis.coinName ?? 'Unknown Asset'}** · Direction: **${analysis.direction ?? 'Neutral'}** · Confidence: **${analysis.confidence ?? '—'}${prob}**`,
    ];
    if (analysis.grade) setup.push(`Grade: **${analysis.grade}**`);
    if (analysis.detectedPatternFamily) {
        const fam = FAMILY_UI_DATA.find(f => f.name === analysis.detectedPatternFamily);
        setup.push(`Pattern Family: **${analysis.detectedPatternFamily}**${fam?.nickname ? ` — "${fam.nickname}"` : ''}`);
    }
    if (analysis.tradeType) setup.push(`Style: **${analysis.tradeType.toUpperCase()}**`);
    if (typeof analysis.validityDurationMinutes === 'number' && analysis.createdAt) {
        const expires = new Date(new Date(analysis.createdAt).getTime() + analysis.validityDurationMinutes * 60000);
        setup.push(`Validity: **${analysis.validityDurationMinutes} min** (until ${expires.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })})`);
    }
    push('**Setup**');
    setup.forEach(s => push(`- ${s}`));
    push('');

    // ── Levels ──
    const entry = analysis.entryPoints?.[0]?.price;
    const sl = analysis.stopLoss;
    const tps = analysis.takeProfit ?? [];
    if (entry || sl || tps.length > 0) {
        push('**Levels**');
        if (entry) push(`- Entry: **${entry}**`);
        if (sl) push(`- Stop Loss: **${sl}**${analysis.stopLossPercentage ? ` (${analysis.stopLossPercentage})` : ''}`);
        tps.forEach((tp, i) => push(`- TP${i + 1}: **${tp.price}**${tp.percentage ? ` (${tp.percentage})` : ''}`));
        if (typeof analysis.rrRatio === 'number') push(`- Risk/Reward: **${fmtRiskReward(analysis.rrRatio, 2)}**`);
        push('');
    }

    // ── Odds ──
    const odds: string[] = [];
    if (typeof analysis.levelProbabilities?.slProbability === 'number') {
        // The Algo engine's SL number is EITHER a barrier-race estimate OR
        // the 100 − P(TP1) UPPER BOUND (stop-hit-or-timeout share) — its
        // reasoning basis says which. A bound must print as a bound:
        // "SL hit: 78%" for a far stop (really "≤78% incl. timeout") read to
        // the model as a point estimate of stop risk.
        const slBasis = analysis.levelProbabilities.slReasoning?.indicatorBasis ?? '';
        const slIsUpperBound = /UPPER\s*BOUND/i.test(slBasis);
        odds.push(slIsUpperBound
            ? `SL hit ≤ **${analysis.levelProbabilities.slProbability}%** (upper bound — worst case incl. timeout, not a point estimate)`
            : `SL hit: **${analysis.levelProbabilities.slProbability}%**`);
    }
    (analysis.levelProbabilities?.tpProbabilities ?? []).forEach(p => {
        odds.push(`TP${p.level ?? '?'}: **${p.probability}%**`);
    });
    if (odds.length > 0) {
        push('**Odds**');
        odds.forEach(o => push(`- ${o}`));
        push('');
    }

    // ── Strategy (the moderator's own markdown when it survived) ──
    const strategy = analysis.strategy;
    if (strategy && strategy !== 'Analysis pending...' && !strategy.startsWith('Parsing Error:') && !strategy.startsWith('Connection Error:')) {
        push('**Strategy**');
        push(strategy);
        push('');
    }

    // ── Market Conditions ──
    const mc = analysis.marketConditions;
    if (mc) {
        const mcBits: string[] = [];
        if (meaningful(mc.pattern)) mcBits.push(`Pattern: ${mc.pattern}`);
        if (meaningful(mc.candleBehavior)) mcBits.push(`Candle Behavior: ${mc.candleBehavior}`);
        if (meaningful(mc.timeframeAlignment)) mcBits.push(`Timeframe Alignment: ${mc.timeframeAlignment}`);
        if (meaningful(mc.rsi)) mcBits.push(`RSI: ${mc.rsi}`);
        if (meaningful(mc.macd)) mcBits.push(`MACD: ${mc.macd}`);
        if (meaningful(mc.sentiment)) mcBits.push(`Sentiment: ${mc.sentiment}`);
        if (mc.prices) {
            const priceBits = Object.entries(mc.prices).filter(([, p]) => meaningful(p));
            if (priceBits.length > 0) mcBits.push(`Prices: ${priceBits.map(([tf, p]) => `${tf} ${p}`).join(' · ')}`);
        }
        if (mcBits.length > 0) {
            push('**Market Conditions**');
            mcBits.forEach(b => push(`- ${b}`));
            push('');
        }
    }

    // ── Detected Patterns ──
    if ((analysis.detectedPatterns?.length ?? 0) > 0) {
        push('**Detected Patterns**');
        analysis.detectedPatterns!.forEach(p => {
            const meta = [p.timeframe, p.type, p.confidence].filter(meaningful).join(', ');
            push(`- **${p.name}**${meta ? ` (${meta})` : ''}${p.description ? ` — ${p.description}` : ''}`);
        });
        push('');
    }

    // ── Key Levels ──
    if (analysis.keyLevels && (analysis.keyLevels.support?.length || analysis.keyLevels.resistance?.length)) {
        push('**Key Levels**');
        if (analysis.keyLevels.support?.length) push(`- Support: ${analysis.keyLevels.support.join(' · ')}`);
        if (analysis.keyLevels.resistance?.length) push(`- Resistance: ${analysis.keyLevels.resistance.join(' · ')}`);
        push('');
    }

    // ── Dual Scenario ──
    const ds = analysis.dualScenarioAnalysis;
    if (ds) {
        push('**Dual Scenario Analysis**');
        if (ds.bullish?.trigger) {
            push(`- Bullish trigger: **${ds.bullish.trigger}**${ds.bullish.confirmation ? ` — confirm: ${ds.bullish.confirmation}` : ''}${ds.bullish.target ? ` · target: **${ds.bullish.target}**` : ''}${ds.bullish.invalidation ? ` · invalidation: ${ds.bullish.invalidation}` : ''}`);
        }
        if (ds.bearish?.trigger) {
            push(`- Bearish trigger: **${ds.bearish.trigger}**${ds.bearish.confirmation ? ` — confirm: ${ds.bearish.confirmation}` : ''}${ds.bearish.target ? ` · target: **${ds.bearish.target}**` : ''}${ds.bearish.invalidation ? ` · invalidation: ${ds.bearish.invalidation}` : ''}`);
        }
        if (ds.selectedScenario) {
            push(`- Selected: **${ds.selectedScenario.toUpperCase()}**${typeof ds.confidenceInSelection === 'number' ? ` (${ds.confidenceInSelection}% confident)` : ''}`);
        }
        if (ds.selectionReasoning) push(`- Reasoning: ${ds.selectionReasoning}`);
        push('');
    }

    // ── Invalidation ──
    if ((analysis.invalidationCriteria?.length ?? 0) > 0) {
        push('**Invalidation**');
        analysis.invalidationCriteria!.forEach(inv => {
            push(`- ${inv.condition || inv.level || inv.note || ''}${inv.level && inv.condition ? ` (${inv.level})` : ''}${inv.note ? ` — ${inv.note}` : ''}`);
        });
        push('');
    }

    // ── Evidence ──
    if ((analysis.evidence?.length ?? 0) > 0) {
        push('**Evidence**');
        analysis.evidence!.forEach(e => {
            push(`- ${e.claim}${e.state ? ` — *${e.state}*` : ''}${e.sources?.length ? ` (Sources: ${e.sources.join(', ')})` : ''}`);
        });
        push('');
    }

    // ── Devil's Advocate ──
    const da = analysis.devilsAdvocate;
    if (da) {
        push("**Devil's Advocate**");
        if (typeof da.riskScore === 'number') push(`- Risk score: **${da.riskScore}/100**`);
        (da.bearCaseReasons ?? []).forEach(r => push(`- ${r}`));
        (da.failureScenarios ?? []).forEach(s => push(`- Failure scenario: ${s}`));
        if (da.crowdedTradeWarning) push(`- ${da.crowdedTradeWarning}`);
        push('');
    }

    return lines.join('\n').trim();
};

/**
 * Build the harness-side markdown sections that render BELOW the plan:
 * everything the old card showed that the model's plan text can't carry
 * (setup quality, calibration, team verdict, validation gate, pattern
 * memory insight, data freshness). Each section renders only when its
 * data exists.
 */
export const buildSupplementMarkdown = (analysis: TradeAnalysis, calibration?: ConfidenceCalibration): string => {
    const lines: string[] = [];
    const push = (s: string) => lines.push(s);

    // ── Setup quality (harness-computed bits around the plan's levels) ──
    const snap = analysis.marketSnapshot as { regime?: { regime?: string; adx?: number }; confluence?: { score?: number; direction?: string; strength?: string; alignment?: string[]; conflicts?: string[] } } | undefined;
    const setupRows: string[][] = [];
    if (analysis.tradeType) setupRows.push(['Style', analysis.tradeType.toUpperCase()]);
    if (snap?.regime?.regime) {
        setupRows.push(['Regime', `${snap.regime.regime.replace(/_/g, ' ')}${typeof snap.regime.adx === 'number' ? ` (ADX ${snap.regime.adx.toFixed(1)})` : ''}`]);
    }
    const ets = analysis.entryTimingScore;
    if (ets && typeof ets.score === 'number') {
        setupRows.push(['Entry timing', `${ets.score}/100${ets.timingQuality ? ` (${ets.timingQuality})` : ''}${ets.suggestedEntry?.reason ? ` — ${ets.suggestedEntry.reason}` : ''}`]);
    }
    if (typeof analysis.rrRatio === 'number') setupRows.push(['Risk/Reward', fmtRiskReward(analysis.rrRatio, 2)]);
    if (analysis.stopLossPercentage) setupRows.push(['Stop distance', analysis.stopLossPercentage]);
    const tp0 = analysis.takeProfit?.[0];
    if (tp0?.percentage) setupRows.push(['TP1 gain', tp0.percentage]);
    const entryP = parseFloat(analysis.entryPoints?.[0]?.price ?? '');
    const slP = parseFloat(analysis.stopLoss ?? '');
    if (Number.isFinite(entryP) && Number.isFinite(slP) && slP !== entryP) {
        const distance = Math.abs(slP - entryP);
        const extended = slP > entryP ? entryP + 1.5 * distance : entryP - 1.5 * distance;
        setupRows.push(['Max loss (150% SL)', `$${extended.toFixed(2)}`]);
    }
    const confluence = snap?.confluence;
    if (confluence && typeof confluence.score === 'number') {
        const aligned = confluence.alignment?.length ?? 0;
        const total = (confluence.alignment?.length ?? 0) + (confluence.conflicts?.length ?? 0);
        setupRows.push(['Confluence', `${confluence.score}/100 ${confluence.direction ?? ''}${total > 0 ? ` · ${aligned}/${total} TFs` : ''}${confluence.strength ? ` · ${confluence.strength}` : ''}`.trim()]);
    }
    if (analysis.createdAt) {
        setupRows.push(['Analyzed', new Date(analysis.createdAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })]);
    }
    if (typeof analysis.validityDurationMinutes === 'number' && analysis.createdAt) {
        const expires = new Date(new Date(analysis.createdAt).getTime() + analysis.validityDurationMinutes * 60000);
        const remainMin = Math.max(0, Math.round((expires.getTime() - Date.now()) / 60000));
        if (remainMin > 0) {
            const h = Math.floor(remainMin / 60);
            const m = remainMin % 60;
            setupRows.push(['Valid for', `~${h > 0 ? `${h}h ` : ''}${m}m (until ${expires.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })})`]);
        }
    }
    if (setupRows.length > 0) {
        push('**Setup quality**');
        push(mdTable(['Metric', 'Value'], setupRows));
        push('');
    }

    // ── Confidence & calibration ──
    const conf = analysis.confidence;
    const tierKey = (conf ?? 'Medium').toLowerCase() as 'high' | 'medium' | 'low' | 'avoid';
    const stats = calibration?.[tierKey];
    const expected = tierKey === 'high' ? 70 : tierKey === 'medium' ? 55 : 40;
    const actual = stats && stats.total >= 3 ? (stats.wins / stats.total) * 100 : null;
    const overconfident = actual !== null && actual < expected - 10;
    const confBits: string[] = [];
    if (analysis.originalConfidence && analysis.originalConfidence !== conf) {
        confBits.push(`Original: ${analysis.originalConfidence} → Adjusted: ${conf}`);
    }
    if (overconfident && actual !== null && stats) {
        const downgrade = tierKey === 'high' ? 'Medium' : tierKey === 'medium' ? 'Low' : 'Avoid';
        confBits.push(`Calibration downgrade — this confidence tier historically wins ${actual.toFixed(0)}% (n=${stats.total}), shown as **${downgrade}**`);
    } else if (actual !== null && stats) {
        confBits.push(`Calibration — tier historically wins ${actual.toFixed(0)}% (n=${stats.total})`);
    }
    const rawProbs = (analysis.analystConsensus?.entries ?? [])
        .map(e => e.probability)
        .filter((p): p is number => typeof p === 'number');
    const rawAvg = rawProbs.length > 0 ? rawProbs.reduce((a, b) => a + b, 0) / rawProbs.length : null;
    if (rawAvg !== null && typeof analysis.probability === 'number' && Math.abs(rawAvg - analysis.probability) >= 8) {
        confBits.push(`Divergence — raw analysts ${Math.round(rawAvg)}% → adjusted verdict ${Math.round(analysis.probability)}%`);
    }
    if (confBits.length > 0) {
        push('**Confidence & calibration**');
        push(mdTable(['', 'Detail'], confBits.map(b => {
            const split = b.split(' — ');
            return split.length > 1 ? [split[0], split.slice(1).join(' — ')] : ['Note', b];
        })));
        push('');
    }

    const consensusEntries = analysis.analystConsensus?.entries ?? [];
    if (consensusEntries.length > 0) {
        push('**Team verdict**');
        const verdictDir = analysis.direction ?? 'Neutral';
        const teamRows = consensusEntries.map(e => {
            const dir = e.direction === 'Long' ? 'Long' : e.direction === 'Short' ? 'Short' : '—';
            const conv = typeof e.probability === 'number' ? `${Math.round(e.probability)}%` : (e.confidence || '—');
            const agrees = e.direction === verdictDir ? 'Agree' : 'Dissent';
            return [e.displayName ?? e.thoughtsKey ?? e.providerId ?? '?', dir, conv, agrees];
        });
        push(mdTable(['Analyst', 'Call', 'Conv.', 'Vs verdict'], teamRows));
        const dissents = consensusEntries.filter(e => e.direction && e.direction !== verdictDir).length;
        if (dissents > 0) push(`\n${dissents} dissent${dissents > 1 ? 's' : ''} from the verdict.`);
        push('');
    }

    // ── Validation gate ──
    const gate = analysis.gateResult;
    if (gate) {
        const penalties: string[] = [];
        const p = gate.penalties;
        if (p.dataIntegrity > 0) penalties.push(`Data −${(p.dataIntegrity * 100).toFixed(0)}%`);
        if (p.patternMemory > 0) penalties.push(`Memory −${(p.patternMemory * 100).toFixed(0)}%`);
        if (p.htfConflict > 0) penalties.push(`HTF −${(p.htfConflict * 100).toFixed(0)}%`);
        if (p.volumeContext > 0) penalties.push(`Volume −${(p.volumeContext * 100).toFixed(0)}%`);
        const biasParts = (['A', 'B', 'C', 'Omega'] as const)
            .map(f => ({ f, v: gate.familyBias[f] }))
            .filter(x => x.v !== 0);
        // The verdict line ALWAYS renders (the card always showed the gate
        // scan result, even a clean PASS); the rest is conditional.
        push('**Validation gate**');
        const gateRows: string[][] = [
            ['Verdict', `${gate.passed ? 'PASS' : 'Adjusted'}${gate.confidenceCap < 1 ? ` — cap ${(gate.confidenceCap * 100).toFixed(0)}%` : ''}`],
        ];
        if (penalties.length > 0) gateRows.push(['Penalties', penalties.join(' · ')]);
        if (gate.suggestedDirection && gate.suggestedDirection !== 'Neutral') gateRows.push(['Pattern memory', `suggests ${gate.suggestedDirection}`]);
        if (biasParts.length > 0) gateRows.push(['Family bias', biasParts.map(x => `${x.f === 'Omega' ? 'Ω' : x.f} ${x.v > 0 ? '+' : ''}${(x.v * 100).toFixed(0)}%`).join(' · ')]);
        push(mdTable(['Field', 'Value'], gateRows));
        const flags = [
            ...(analysis.validationWarnings ?? []).map(w => `⚠ ${w}`),
            ...(gate.warnings ?? []).map(w => `⚠ ${w}`),
            ...(gate.insights ?? []).map(i => `💡 ${i}`),
            ...(analysis.riskVeto ? [`⛔ **Risk veto:** ${analysis.riskVeto}`] : []),
        ];
        flags.forEach(f => push(`- ${f}`));
        push('');
    }

    // ── Pattern memory insight ──
    if (analysis.historicalCorrelation && analysis.historicalCorrelation !== 'N/A') {
        push('**Pattern memory insight**');
        push(`> ${analysis.historicalCorrelation}`);
        push('');
    }

    // ── Data freshness ──
    const snapshot = analysis.marketSnapshot as { dataTimestamp?: string } | undefined;
    if (snapshot?.dataTimestamp) {
        const ageMin = Math.max(0, Math.round((Date.now() - new Date(snapshot.dataTimestamp).getTime()) / 60000));
        if (ageMin > 10) {
            push('**Data freshness**');
            push(`- Market snapshot ${ageMin}m old — treat confidence as provisional.`);
            push('');
        }
    }

    return lines.join('\n').trim();
};

/**
 * Render a raw trade-plan JSON object as readable multi-line text.
 *
 * Used when a model ignores the requested output format and returns a
 * JSON trade plan instead — the card shows this readable summary rather than
 * the raw JSON blob.
 */
export const formatAnalysisForDisplay = (analysis: any): string => {
    if (!analysis || typeof analysis !== 'object') return '';
    const parts: string[] = [];
    if (analysis.coinName) parts.push(`**Coin:** ${analysis.coinName}`);
    if (analysis.direction) parts.push(`**Direction:** ${analysis.direction}`);
    const entries = Array.isArray(analysis.entryPoints)
        ? analysis.entryPoints.map((e: any) => e?.price).filter(Boolean).join(', ')
        : '';
    if (entries) parts.push(`**Entry:** ${entries}`);
    if (analysis.stopLoss) parts.push(`**Stop Loss:** ${analysis.stopLoss}`);
    const tps = Array.isArray(analysis.takeProfit)
        ? analysis.takeProfit.map((t: any) => t?.price).filter(Boolean).join(', ')
        : '';
    if (tps) parts.push(`**Take Profit:** ${tps}`);
    if (typeof analysis.probability === 'number' && !isNaN(analysis.probability)) {
        parts.push(`**Probability:** ${analysis.probability}%`);
    }
    if (analysis.confidence) parts.push(`**Confidence:** ${analysis.confidence}`);
    if (analysis.strategy) parts.push(`**Strategy:** ${analysis.strategy}`);
    if (analysis.keyLevels && typeof analysis.keyLevels === 'object') {
        const sup = Array.isArray(analysis.keyLevels.support) ? analysis.keyLevels.support.join(', ') : '';
        const res = Array.isArray(analysis.keyLevels.resistance) ? analysis.keyLevels.resistance.join(', ') : '';
        if (sup || res) parts.push(`**Key Levels:** Support ${sup || '—'} | Resistance ${res || '—'}`);
    }
    return parts.join('\n');
};

/**
 * Extract a numeric price from a string. Range entries ("3210 - 3220",
 * "3000 to 3050") resolve to their midpoint so entry-relative SL/zone math
 * uses one consistent value — range-unaware copies elsewhere used to differ
 * by import site, silently skewing SL-distance math. Whitespace is preserved
 * so a trailing annotation ("94500 4h") can't glue its digits onto the number
 * (→ 945004).
 *
 * THE one price parser: chartData, keyLevels, avoidReason, debateLevels,
 * disciplineAnalytics, hybridChartDrift, paperPnl, ticketSize and trustSurface
 * import it directly (verified acyclic — nothing analysisUtils pulls in reads
 * those files), so no drifted `replace(/[$,\s]/g,'')` copy exists to move into
 * a separate priceText leaf module.
 */
export const parsePrice = (priceStr: string): number => {
    if (!priceStr) return NaN;
    // Remove commas (e.g. 69,000 -> 69000); whitespace stays intact.
    const cleanStr = priceStr.replace(/,/g, '');
    // The trailing lookahead stops a timeframe-annotated price with a dash
    // ("94500 - 4h") from matching as a range — greedy matching turned it
    // into the midpoint of 94500 and 4.
    const range = cleanStr.match(/(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)(?!\s*[a-zA-Z])/i);
    if (range) {
        return (parseFloat(range[1]) + parseFloat(range[2])) / 2;
    }
    // Optional leading minus: a signed value like "-100" must parse as -100,
    // not 100 (the old pattern dropped the sign). The minus only binds when
    // it immediately precedes the digits.
    const match = cleanStr.match(/(-?\d+(?:\.\d+)?)/);
    if (match) {
        return parseFloat(match[0]);
    }
    return NaN;
};

/**
 * Prose trade-plan rescue — parse the moderator's MARKDOWN VERDICT PROSE when
 * the structured <JSON_PLAN> fails to parse, so the card always carries the
 * coin name, direction, levels, and probability in the same markdown format
 * instead of a dead "Unknown Asset · Neutral" fallback. Regex-bounded and
 * conservative: only labeled fields are taken; anything unclear stays absent
 * (sanitizeTradeAnalysis fills safe defaults).
 */
export interface ProseTradePlan {
    coinName?: string;
    direction?: 'Long' | 'Short';
    entry?: string;
    stopLoss?: string;
    takeProfit?: string;
    probability?: number;
    confidence?: string;
}

export const parseProseTradePlan = (text: string): ProseTradePlan | null => {
    if (!text || typeof text !== 'string') return null;
    const out: ProseTradePlan = {};

    // Coin: first uppercase ticker (BTCUSDT / ETHUSD / SOLPERP). The greedy
    // base would swallow the suffix ("BTCUSDT" → "BTC" + "USDT"), so capture
    // the WHOLE token and normalize the quote suffix.
    const coin = text.match(/\b[A-Z]{2,10}(?:USDT|USD|PERP)\b/i);
    if (coin) out.coinName = `${coin[0].toUpperCase().replace(/(?:USDT|USD|PERP)$/i, '')}USDT`;

    // Direction: a direction/bias/verdict label followed closely by long/short.
    const dir = text.match(/\b(?:direction|bias|verdict|position|call)[^.\n]{0,30}?\b(long|short)\b/i);
    if (dir) out.direction = dir[1].toLowerCase() === 'long' ? 'Long' : 'Short';

    // Entry / SL / TP: labeled numbers (first labeled match wins).
    const entry = text.match(/\b(?:entry|entries|enter)\b[^0-9]{0,25}?(\d{1,7}(?:[.,]\d{1,4})?)/i);
    if (entry) out.entry = entry[1];
    const sl = text.match(/\b(?:stop\s*loss|stop-loss|SL)\b[^0-9]{0,25}?(\d{1,7}(?:[.,]\d{1,4})?)/i);
    if (sl) out.stopLoss = sl[1];
    const tp = text.match(/\b(?:take\s*profit|take-profit|TP1?|target)\b[^0-9]{0,25}?(\d{1,7}(?:[.,]\d{1,4})?)/i);
    if (tp) out.takeProfit = tp[1];

    // Probability: NN% near a probability word; clamped 0-100.
    const prob = text.match(/\b(?:probability|prob|chance|likelihood)\b[^0-9]{0,30}?(\d{1,3})\s*%/i);
    if (prob) out.probability = Math.min(100, Math.max(0, parseInt(prob[1], 10)));

    // Confidence grade: High/Medium/Low/Avoid near the word confidence.
    const conf = text.match(/\bconfidence\b[^.\n]{0,30}?\b(high|medium|low|avoid)\b/i);
    if (conf) out.confidence = conf[1].charAt(0).toUpperCase() + conf[1].slice(1);

    return Object.keys(out).length > 0 ? out : null;
};

/**
 * The full structured plan recovered from the moderator's markdown — every
 * field the old JSON schema carried, organized into TradeAnalysis-shaped
 * sections. `parseMarkdownTradePlan` fills what the labels provide; anything
 * absent stays undefined (sanitizeTradeAnalysis supplies safe defaults).
 */
export interface MarkdownTradePlan extends ProseTradePlan {
    grade?: string;
    patternFamily?: string;
    validityWindow?: string;
    historicalCorrelation?: string;
    strategy?: string;
    /** Controlled family vocabulary (types/strategy) — the plan's explicit
     *  "Strategy Family" line when the moderator named one. */
    strategyFamily?: string;
    marketConditions?: {
        pattern?: string;
        candleBehavior?: string;
        timeframeAlignment?: string;
        rsi?: string;
        macd?: string;
        sentiment?: string;
        prices?: Record<string, string>;
    };
    detectedPatterns?: { name: string; timeframe?: string; type?: string; confidence?: string; description?: string }[];
    support?: string[];
    resistance?: string[];
    dualScenario?: {
        bullish?: { trigger?: string; confirmation?: string; target?: string; invalidation?: string };
        bearish?: { trigger?: string; confirmation?: string; target?: string; invalidation?: string };
        selected?: string;
        reasoning?: string;
        confidence?: number;
    };
    invalidations?: { level?: string; category?: string; condition?: string; note?: string }[];
    devilsAdvocate?: { bearCaseReasons?: string[]; failureScenarios?: string[]; crowdedTradeWarning?: string; riskScore?: number };
    slProbability?: number;
    tpProbabilities?: { level: number; probability: number }[];
    takeProfits?: { price: string; percentage?: string }[];
    evidence?: { claim: string; state?: string; sources?: string[] }[];
}

/**
 * Parse the moderator's MARKDOWN trade plan (the ONLY output contract now —
 * no JSON anywhere). Labeled bullet lines ("- **Coin:** BTCUSDT" or
 * "Direction: Short") are extracted deterministically — the full field set
 * from the old JSON schema, organized in sections. When no labeled fields
 * are found, the free-form prose parser rescues the plan. The plan block
 * itself doubles as the card's strategy markdown.
 */
export const isBindingMarkdownPlan = (plan: MarkdownTradePlan | null | undefined): boolean => {
    if (!plan) return false;
    const conf = (plan.confidence || '').toLowerCase();
    if ((plan.direction === 'Long' || plan.direction === 'Short') && conf === 'avoid') return false;
    if (conf === 'avoid') return true;
    if (!plan.direction) return false;
    const tps = plan.takeProfits?.length || (plan.takeProfit ? 1 : 0);
    return Boolean(plan.entry && plan.stopLoss && tps > 0);
};

export const parseMarkdownTradePlan = (text: string): MarkdownTradePlan | null => {
    if (!text || typeof text !== 'string') return null;
    const out: MarkdownTradePlan = {};

    // Labeled-line extractor: "- **Label:** value" / "**Label:** value" /
    // "Label: value". Returns the first non-empty value for the label.
    const field = (labels: string[]): string | undefined => {
        for (const label of labels) {
            const escaped = escapeRegExp(label);
            // "- **Coin:** value" / "**Coin:** value" / "Coin: value" —
            // the closing bold stars come AFTER the colon in **Coin:**, so
            // optional stars are allowed on both sides of it.
            const m = text.match(new RegExp(`(?:^|\\n)\\s*(?:-\\s*)?\\*{0,2}${escaped}\\*{0,2}\\s*[:：]\\s*\\*{0,2}\\s*([^\\n]+)`, 'i'));
            if (m && m[1].trim()) return m[1].trim().replace(/^\*+\s*/, '');
        }
        return undefined;
    };
    // ALL matching lines for a numbered label ("Pattern 1", "Invalidation 2"…).
    const fields = (labels: string[]): string[] => {
        const outList: string[] = [];
        for (const label of labels) {
            const escaped = escapeRegExp(label);
            const re = new RegExp(`(?:^|\\n)\\s*(?:-\\s*)?\\*{0,2}${escaped}\\*{0,2}\\s*[:：]\\s*\\*{0,2}\\s*([^\\n]+)`, 'gi');
            let m: RegExpExecArray | null;
            while ((m = re.exec(text)) !== null) {
                if (m[1].trim()) outList.push(m[1].trim().replace(/^\*+\s*/, ''));
            }
        }
        return outList;
    };
    // First number in a value ("95000 — Support retest" → "95000").
    const num = (value: string | undefined): string | undefined => {
        if (!value) return undefined;
        const m = value.match(/(\d{1,7}(?:[.,]\d{1,4})?)/);
        return m ? m[1] : undefined;
    };
    const numOr = (value: string | undefined, fallback: number): number => {
        const n = parseFloat(num(value)?.replace(/,/g, '') ?? '');
        return Number.isFinite(n) ? n : fallback;
    };
    const splitList = (value: string | undefined): string[] | undefined => {
        if (!value) return undefined;
        return value.split(',').map(s => s.trim()).filter(Boolean);
    };

    // ── Setup ──
    const coin = field(['Coin', 'Asset', 'Symbol']);
    if (coin) out.coinName = `${coin.toUpperCase().replace(/(?:USDT|USD|PERP)$/i, '')}USDT`;
    const dir = field(['Direction', 'Bias']);
    if (dir && /long/i.test(dir)) out.direction = 'Long';
    else if (dir && /short/i.test(dir)) out.direction = 'Short';
    out.grade = field(['Grade']);
    out.patternFamily = field(['Pattern Family']);
    out.validityWindow = field(['Validity Window']);

    // ── Levels ──
    const entry = num(field(['Entry']));
    if (entry) out.entry = entry;
    const sl = num(field(['Stop Loss', 'Stop-Loss', 'SL']));
    if (sl) out.stopLoss = sl;
    const takeProfits: { price: string; percentage?: string }[] = [];
    ([
        ['Take Profit 1', 'Take Profit', 'TP1', 'Target'],
        ['Take Profit 2', 'TP2'],
        ['Take Profit 3', 'TP3'],
    ] as string[][]).forEach(labels => {
        const raw = field(labels);
        const price = num(raw);
        if (!price) return;
        const pct = raw?.match(/\(([^)]+)\)/)?.[1]?.trim();
        takeProfits.push({ price, percentage: pct && !/%\s*hit/i.test(pct) ? pct : undefined });
    });
    if (takeProfits.length > 0) {
        out.takeProfits = takeProfits;
        out.takeProfit = takeProfits[0].price;
    }

    // ── Odds ──
    const prob = field(['Probability', 'Prob']);
    if (prob) {
        const m = prob.match(/(\d{1,3})/);
        if (m) out.probability = Math.min(100, Math.max(0, parseInt(m[1], 10)));
    }
    const conf = field(['Confidence']);
    if (conf && /high|medium|low|avoid/i.test(conf)) {
        out.confidence = conf.charAt(0).toUpperCase() + conf.slice(1).toLowerCase();
    }
    const slProb = numOr(field(['SL Probability']), NaN);
    if (Number.isFinite(slProb)) out.slProbability = Math.min(100, Math.max(0, slProb));
    const tpProbs: { level: number; probability: number }[] = [];
    (['TP1 Probability', 'TP2 Probability', 'TP3 Probability'] as const).forEach((label, i) => {
        const p = numOr(field([label]), NaN);
        if (Number.isFinite(p)) tpProbs.push({ level: i + 1, probability: Math.min(100, Math.max(0, p)) });
    });
    if (tpProbs.length > 0) out.tpProbabilities = tpProbs;

    // ── Strategy ──
    out.strategy = field(['Strategy']);
    // "Strategy Family" is a distinct label — the field() regex anchors the
    // colon right after the label, so it never steals the "Strategy" line.
    out.strategyFamily = field(['Strategy Family']);
    out.historicalCorrelation = field(['Historical Correlation']);

    // ── Market Conditions ──
    const pattern = field(['Pattern']);
    const candleBehavior = field(['Candle Behavior']);
    const timeframeAlignment = field(['Timeframe Alignment']);
    const rsi = field(['RSI']);
    const macd = field(['MACD']);
    const sentiment = field(['Sentiment']);
    const pricesRaw = field(['Prices']);
    let prices: Record<string, string> | undefined;
    if (pricesRaw) {
        const parsed: Record<string, string> = {};
        pricesRaw.split('·').forEach(seg => {
            const m = seg.match(/(\d+[mh])\s+([\d,.]+)/i);
            if (m) parsed[m[1].toLowerCase()] = m[2];
        });
        if (Object.keys(parsed).length > 0) prices = parsed;
    }
    if (pattern || candleBehavior || timeframeAlignment || rsi || macd || sentiment || prices) {
        out.marketConditions = { pattern, candleBehavior, timeframeAlignment, rsi, macd, sentiment, prices };
    }

    // ── Detected Patterns ──
    const patternRows = fields(['Pattern 1', 'Pattern 2', 'Pattern 3', 'Pattern 4']);
    if (patternRows.length > 0) {
        out.detectedPatterns = patternRows.map(row => {
            const meta = row.match(/^([^(]+?)\s*\(([^)]*)\)\s*[—\-–]?\s*(.*)$/);
            if (!meta) return { name: row };
            const [name, inside, description] = [meta[1].trim(), meta[2], meta[3]?.trim()];
            const parts = inside.split(',').map(s => s.trim());
            return { name, timeframe: parts[0] || undefined, type: parts[1] || undefined, confidence: parts[2] || undefined, description };
        });
    }

    // ── Key Levels ──
    const support = splitList(field(['Support']));
    if (support) out.support = support;
    const resistance = splitList(field(['Resistance']));
    if (resistance) out.resistance = resistance;

    // ── Dual Scenario ──
    const bullishTrigger = field(['Bullish Trigger']);
    const bullishTarget = num(field(['Bullish Target']));
    const bullishInvalidation = num(field(['Bullish Invalidation']));
    const bearishTrigger = field(['Bearish Trigger']);
    const bearishTarget = num(field(['Bearish Target']));
    const bearishInvalidation = num(field(['Bearish Invalidation']));
    const selectedScenario = field(['Selected Scenario']);
    if (bullishTrigger || bullishTarget || bullishInvalidation || bearishTrigger || bearishTarget || bearishInvalidation || selectedScenario) {
        const selMatch = selectedScenario?.match(/^([^—\-–]+?)\s*[—\-–]\s*(.*)$/);
        out.dualScenario = {
            bullish: { trigger: num(bullishTrigger) ?? undefined, confirmation: bullishTrigger?.split('—')[1]?.trim() || bullishTrigger?.split('–')[1]?.trim(), target: bullishTarget, invalidation: bullishInvalidation },
            bearish: { trigger: num(bearishTrigger) ?? undefined, confirmation: bearishTrigger?.split('—')[1]?.trim() || bearishTrigger?.split('–')[1]?.trim(), target: bearishTarget, invalidation: bearishInvalidation },
            selected: selMatch ? selMatch[1].trim() : selectedScenario,
            reasoning: selMatch ? selMatch[2].trim() : undefined,
            confidence: Number.isFinite(numOr(field(['Scenario Confidence']), NaN)) ? numOr(field(['Scenario Confidence']), NaN) : undefined,
        };
    }

    // ── Invalidation Criteria ──
    const invalidationRows = fields(['Invalidation 1', 'Invalidation 2', 'Invalidation 3', 'Invalidation 4']);
    if (invalidationRows.length > 0) {
        out.invalidations = invalidationRows.map(row => {
            const parts = row.split('—').map(s => s.trim());
            const first = parts[0] ?? '';
            // '[\dhms]+' FIRST — the digit-only alternative would match "5" in
            // "5h30m" and, with the rest optional, never backtrack to the full
            // duration token.
            const levelMatch = first.match(/^([\dhms]+|[\d,.]+)\s*(?:\(([^)]*)\))?/);
            return {
                level: levelMatch?.[1] ?? first,
                category: levelMatch?.[2] || undefined,
                condition: parts[1] || undefined,
                note: parts[2] || undefined,
            };
        });
    }

    // ── Devil's Advocate ──
    const bearCase = splitList(field(['Bear Case']));
    const failureScenarios = splitList(field(['Failure Scenarios']));
    const crowdedTradeWarning = field(['Crowded Trade Warning']);
    const riskScore = numOr(field(['Risk Score']), NaN);
    if (bearCase || failureScenarios || crowdedTradeWarning || Number.isFinite(riskScore)) {
        out.devilsAdvocate = {
            bearCaseReasons: bearCase,
            failureScenarios,
            crowdedTradeWarning,
            riskScore: Number.isFinite(riskScore) ? Math.min(100, Math.max(0, riskScore)) : undefined,
        };
    }

    // ── Evidence ──
    const evidenceRows = fields(['Evidence 1', 'Evidence 2', 'Evidence 3', 'Evidence 4']);
    if (evidenceRows.length > 0) {
        out.evidence = evidenceRows.map(row => {
            const parts = row.split('—').map(s => s.trim());
            const sourcesMatch = parts.find(p => /^sources?:/i.test(p));
            return {
                claim: parts[0] ?? row,
                state: /^(observed|partial|unobserved|refuted)$/i.test(parts[1] ?? '') ? parts[1].toLowerCase() : undefined,
                sources: sourcesMatch ? sourcesMatch.replace(/^sources?:/i, '').split(',').map(s => s.trim()).filter(Boolean) : undefined,
            };
        });
    }

    // Nothing labeled (every value still undefined/empty) — rescue from
    // free-form prose. Object.keys is NOT enough: several fields are assigned
    // unconditionally with undefined values.
    const hasAnyValue = Object.values(out).some(v =>
        v !== undefined
        && !(Array.isArray(v) && v.length === 0)
        && !(typeof v === 'object' && v !== null && Object.keys(v).length === 0)
    );
    if (!hasAnyValue) return parseProseTradePlan(text);
    return out;
};

/**
 * Map a parsed markdown plan onto a TradeAnalysis-shaped object — every
 * field the old JSON schema carried, now sourced from the labeled markdown.
 * sanitizeTradeAnalysis (zod, lenient) fills safe defaults for anything
 * absent at the call site.
 */
export const tradePlanToAnalysis = (plan: MarkdownTradePlan): Record<string, unknown> => {
    // "4h" → 240 · "5h30m" → 330 · "330" → 330 (validity window in minutes).
    const validityMinutes = ((): number | undefined => {
        if (!plan.validityWindow) return undefined;
        const h = plan.validityWindow.match(/(\d+)\s*h/i);
        const m = plan.validityWindow.match(/(\d+)\s*m/i);
        const pure = plan.validityWindow.match(/^(\d+)$/);
        if (h || m) return (h ? parseInt(h[1], 10) * 60 : 0) + (m ? parseInt(m[1], 10) : 0);
        if (pure) return parseInt(pure[1], 10);
        return undefined;
    })();

    const ds = plan.dualScenario;
    const selected = ds?.selected?.toLowerCase();
    return {
        coinName: plan.coinName,
        direction: plan.direction ?? 'Neutral',
        confidence: plan.confidence ?? 'Low',
        probability: plan.probability,
        grade: plan.grade,
        strategy: plan.strategy,
        // Explicit plan line first; free-text strategy as the classifier
        // fallback. Undefined stays undefined — no forced bucket.
        strategyFamily: normalizeStrategyFamily(plan.strategyFamily, classifyStrategyFamily)
            ?? classifyStrategyFamily(plan.strategy),
        historicalCorrelation: plan.historicalCorrelation,
        detectedPatternFamily: plan.patternFamily,
        validityDurationMinutes: validityMinutes,
        entryPoints: plan.entry ? [{ price: plan.entry }] : undefined,
        stopLoss: plan.stopLoss,
        takeProfit: (plan.takeProfits?.length
            ? plan.takeProfits
            : plan.takeProfit
                ? [{ price: plan.takeProfit }]
                : undefined
        )?.map(t => ({ price: t.price, percentage: t.percentage })),
        marketConditions: plan.marketConditions
            ? {
                pattern: plan.marketConditions.pattern ?? '',
                candleBehavior: plan.marketConditions.candleBehavior ?? '',
                timeframeAlignment: plan.marketConditions.timeframeAlignment ?? '',
                rsi: plan.marketConditions.rsi ?? '',
                macd: plan.marketConditions.macd ?? '',
                sentiment: plan.marketConditions.sentiment ?? '',
                prices: plan.marketConditions.prices,
            }
            : undefined,
        detectedPatterns: plan.detectedPatterns ?? undefined,
        keyLevels: plan.support || plan.resistance
            ? { support: plan.support ?? [], resistance: plan.resistance ?? [] }
            : undefined,
        dualScenarioAnalysis: ds
            ? {
                bullish: { trigger: ds.bullish?.trigger ?? '', confirmation: ds.bullish?.confirmation ?? '', target: ds.bullish?.target ?? '', invalidation: ds.bullish?.invalidation ?? '' },
                bearish: { trigger: ds.bearish?.trigger ?? '', confirmation: ds.bearish?.confirmation ?? '', target: ds.bearish?.target ?? '', invalidation: ds.bearish?.invalidation ?? '' },
                // Unrecognized/absent selection → 'neutral', mirroring the
                // JSON boundary (schemas/tradeAnalysis.ts dualScenario
                // coercion): the old `: 'bullish'` fallback fabricated a
                // bullish CALL out of prose garbage — the same way the JSON
                // boundary used to before its own coercion fix.
                selectedScenario: selected === 'bearish' ? 'bearish' : selected === 'bullish' ? 'bullish' : 'neutral',
                selectionReasoning: ds.reasoning ?? '',
                confidenceInSelection: ds.confidence ?? 0,
            }
            : undefined,
        levelProbabilities: plan.slProbability !== undefined || (plan.tpProbabilities?.length ?? 0) > 0
            ? {
                slProbability: plan.slProbability ?? 0,
                tpProbabilities: (plan.tpProbabilities ?? []).map(p => ({ level: p.level, probability: p.probability })),
            }
            : undefined,
        devilsAdvocate: plan.devilsAdvocate ?? undefined,
        evidence: plan.evidence ?? undefined,
        invalidationCriteria: plan.invalidations ?? undefined,
    };
};

/**
 * Strip the structured-plan scaffolding from a moderator's markdown response
 * (<JSON_PLAN>, </DEBATE_END>, error/clarification markers) so the prose can
 * render as the card's strategy text — the JSON schema never shows in chat.
 */
export const stripPlanTags = (text: string): string =>
    (text || '')
        .replace(/<JSON_PLAN>[\s\S]*?<\/JSON_PLAN>/gi, '')
        .replace(/<\/?DEBATE_END>/gi, '')
        .replace(/<MODERATOR_ERROR>[\s\S]*?<\/MODERATOR_ERROR>/gi, '')
        .replace(CLARIFICATION_MARKERS_RE, '')
        .replace(MODERATOR_RETRY_RE, '')
        .trim();

const CLARIFICATION_LABEL_RE = /\b(?:Macro(?:\s*(?:&?\s*Volatility)?)?|Technical|Risk(?:\s*(?:&?\s*Execution)?)?|Analyst\s+[A-C]|[A-Z][A-Za-z]+ Analyst)\s*:/g;

/** Clarification rounds address each analyst with a question — not a trade plan. */
export const looksLikeClarificationDump = (text: string): boolean => {
    if (!text) return false;
    const labels = text.match(CLARIFICATION_LABEL_RE)?.length ?? 0;
    const questions = text.match(/\?/g)?.length ?? 0;
    return labels >= 2 && questions >= 2;
};

const ANALYST_ROLE_MENTION_RE = /\b(?:macro(?:\s*&\s*volatility)?\s+analyst|technical\s+analyst|risk(?:\s*&\s*execution)?(?:\s+specialist)?)\b/gi;

/**
 * Last-round moderator essays that recap the debate (role-by-role, round
 * numbers, a "Moderator Verdict" heading). Those belong in the debate floor, not
 * in the trading-signal Strategy block.
 */
export const looksLikeModeratorVerdictDump = (text: string): boolean => {
    if (!text) return false;
    if (/\bmoderator\s+verdict\b/i.test(text)) return true;
    const roleHits = text.match(ANALYST_ROLE_MENTION_RE)?.length ?? 0;
    if (roleHits >= 2) return true;
    if (text.length > 600 && /\brounds?\s+\d/i.test(text)) return true;
    return false;
};

const cleanStrategyCandidate = (text?: string): string => {
    if (!text) return '';
    if (text.startsWith('Parsing Error:') || text.startsWith('Connection Error:')) return '';
    const cleaned = stripPlanTags(text).replace(/^\s*\*{0,2}\s*moderator\s+verdict\*{0,2}\s*[:—-]?\s*/i, '').trim();
    if (!cleaned || looksLikeClarificationDump(cleaned) || looksLikeModeratorVerdictDump(cleaned)) return '';
    return cleaned;
};

/**
 * Short plan/strategy copy for the signal card. Never the full moderator
 * verdict recap — that lives in the debate transcript.
 */
export const extractSignalStrategyText = (
    analysis: TradeAnalysis,
    debateTurns?: DebateTurn[],
): string => {
    const fromAnalysis = cleanStrategyCandidate(analysis.strategy);
    if (fromAnalysis) {
        const parsed = parseMarkdownTradePlan(fromAnalysis);
        if (parsed?.strategy && !looksLikeModeratorVerdictDump(parsed.strategy)) {
            return parsed.strategy.trim();
        }
        const split = fromAnalysis.split(/\n\s*(?:\*{0,2}\s*)?FINAL TRADE PLAN(?:\*{0,2})?\s*\n/i);
        const prose = (split[0] || '').trim();
        if (prose && prose.length <= 500 && !looksLikeModeratorVerdictDump(prose)) return prose;
        return '';
    }
    const last = extractFinalVerdictText(debateTurns, analysis.strategy);
    const split = last.split(/\n\s*(?:\*{0,2}\s*)?FINAL TRADE PLAN(?:\*{0,2})?\s*\n/i);
    const prose = (split[0] || '').replace(/^\s*\*{0,2}Verdict\*{0,2}\s*\n+/i, '').trim();
    if (prose && prose.length <= 500 && !looksLikeModeratorVerdictDump(prose)) return prose;
    return '';
};

/**
 * Last moderator turn that is actually a verdict (not a clarification dump).
 * Falls back to cleaned strategy text when debate turns are missing.
 */
export interface LevelHitOdds {
    sl?: number;
    tp: [number | undefined, number | undefined, number | undefined];
}

const clampPct = (n: number): number => Math.min(100, Math.max(0, Math.round(n)));

/**
 * SL / TP1–TP3 hit odds. Prefers stored levelProbabilities; otherwise mines
 * the moderator plan markdown so older cards still show %.
 */
export const resolveLevelHitOdds = (
    analysis: TradeAnalysis,
    debateTurns?: DebateTurn[],
): LevelHitOdds => {
    const stored = analysis.levelProbabilities;
    const slStored = typeof stored?.slProbability === 'number' ? clampPct(stored.slProbability) : undefined;
    const tpFrom = (level: number): number | undefined => {
        const fromArr = stored?.tpProbabilities?.find(p => p.level === level)?.probability;
        if (typeof fromArr === 'number') return clampPct(fromArr);
        const legacy = level === 1 ? stored?.tp1Probability : level === 2 ? stored?.tp2Probability : stored?.tp3Probability;
        return typeof legacy === 'number' ? clampPct(legacy) : undefined;
    };
    const tpStored: LevelHitOdds['tp'] = [tpFrom(1), tpFrom(2), tpFrom(3)];
    if (slStored !== undefined || tpStored.some(v => v !== undefined)) {
        return { sl: slStored, tp: tpStored };
    }

    const parsed = parseMarkdownTradePlan([
        extractFinalVerdictText(debateTurns, analysis.strategy),
        analysis.strategy,
    ].filter(Boolean).join('\n'));
    return {
        sl: typeof parsed?.slProbability === 'number' ? clampPct(parsed.slProbability) : undefined,
        tp: [1, 2, 3].map(level => {
            const p = parsed?.tpProbabilities?.find(x => x.level === level)?.probability;
            return typeof p === 'number' ? clampPct(p) : undefined;
        }) as LevelHitOdds['tp'],
    };
};

export const extractFinalVerdictText = (
    debateTurns?: DebateTurn[],
    strategy?: string,
): string => {
    const moderatorTurns = (debateTurns ?? []).filter(t => t.speaker === 'Moderator' && t.text?.trim());
    const last = stripPlanTags(moderatorTurns[moderatorTurns.length - 1]?.text ?? '');
    if (last && !looksLikeClarificationDump(last)) return last;

    const cleanedStrategy = strategy
        && !strategy.startsWith('Parsing Error:')
        && !strategy.startsWith('Connection Error:')
        ? stripPlanTags(strategy)
        : '';
    if (cleanedStrategy && !looksLikeClarificationDump(cleanedStrategy)) return cleanedStrategy;
    return '';
};

export const formatInvalidationLine = (analysis: TradeAnalysis): string => {
    const first = analysis.invalidationCriteria?.[0];
    if (!first) return '';
    const condition = (first.condition || '').trim();
    const level = (first.level || '').trim();
    if (condition && level && !condition.includes(level)) return `${condition} (${level})`;
    return condition || level || (first.note || '').trim();
};

export const signalDirectionLabel = (direction?: string, confidence?: string): string => {
    if (confidence === 'Avoid' || direction === 'Neutral' || direction === 'Avoid') return 'No trade';
    if (direction === 'Long') return 'Buy';
    if (direction === 'Short') return 'Sell';
    return direction || 'Neutral';
};

export const explainNoTrade = (analysis: { direction?: string; confidence?: string; riskVeto?: string; validationWarnings?: string[] }): string => {
    if (analysis.confidence === 'Avoid') {
        const extra = (analysis.riskVeto || analysis.validationWarnings?.find(Boolean) || '').trim();
        return extra
            ? `Skip this setup. Avoid means do not enter — ${extra}`
            : 'Skip this setup. Avoid means there is no trade to take; autopilot will not watch for a win or loss.';
    }
    return 'Skip this setup. Neutral means no directional edge; autopilot will not watch for a win or loss.';
};

/**
 * Why this card is High / Medium / Low / Avoid — assembled from the plan,
 * gate, and validation fields so the ticket does not just show the label.
 */
export const explainSignalConfidence = (analysis: TradeAnalysis): string => {
    const conf = analysis.confidence || 'Medium';
    const bits: string[] = [];
    const p = typeof analysis.probability === 'number' ? Math.round(analysis.probability) : undefined;

    if (analysis.riskVeto) bits.push(analysis.riskVeto);
    if (analysis.originalConfidence && analysis.originalConfidence !== conf) {
        bits.push(`downgraded from ${analysis.originalConfidence} after validation`);
    }

    const gate = analysis.gateResult;
    if (gate) {
        if (typeof gate.confidenceCap === 'number' && gate.confidenceCap < 1) {
            bits.push(`pattern gate capped conviction at ${Math.round(gate.confidenceCap * 100)}%`);
        }
        if (!gate.passed) bits.push('validation gate adjusted the plan');
        const pen = gate.penalties;
        if (pen) {
            if (pen.patternMemory > 0) bits.push('similar losing setups in pattern memory');
            if (pen.htfConflict > 0) bits.push('higher-timeframe conflict');
            if (pen.dataIntegrity > 0) bits.push('incomplete or conflicting market data');
            if (pen.volumeContext > 0) bits.push('weak volume context');
        }
        const warning = (analysis.validationWarnings ?? gate.warnings ?? []).find(w => w.trim());
        if (warning && bits.length < 3) bits.push(warning.replace(/^⚠\s*/, '').trim());
    }

    if (typeof analysis.rrRatio === 'number') {
        if (analysis.rrRatio < 1.2) {
            bits.push(`R:R ${fmtRiskReward(analysis.rrRatio, 2)} is below the 1.2 floor (max 54% / Grade D)`);
        } else if (analysis.rrRatio < 1.5 && (conf === 'High' || (p !== undefined && p >= 70))) {
            bits.push(`R:R ${fmtRiskReward(analysis.rrRatio, 2)} cannot support High (cap 69% / Grade C)`);
        }
    }

    if (analysis.direction === 'Neutral') bits.push('no tradeable edge (Neutral / no-trade)');

    if (p !== undefined) {
        if (conf === 'Avoid' && p >= 55) {
            bits.push(`${p}% probability but the verdict is still Avoid — treat as a no-trade`);
        } else if (conf === 'Avoid') {
            bits.push(`${p}% probability is in the Avoid / no-trade band`);
        } else if (conf === 'Low') {
            bits.push(`${p}% probability maps to Low (Grade D)`);
        } else if (conf === 'Medium') {
            bits.push(`${p}% probability maps to Medium (Grade C)`);
        } else if (conf === 'High') {
            bits.push(`${p}% probability with High conviction`);
        }
    } else if (analysis.grade) {
        bits.push(`setup grade ${analysis.grade}`);
    }

    const unique = [...new Set(bits)].slice(0, 4);
    if (unique.length === 0) return `${conf} conviction on this setup.`;
    return `${conf} because ${unique.join('; ')}.`;
};

/**
 * Compact ticket markdown for copy/export — GFM tables so levels and hit %
 * line up. Never the moderator recap or the full analysis dump.
 */
export const buildTradingSignalMarkdown = (
    analysis: TradeAnalysis,
    debateTurns?: DebateTurn[],
): string => {
    const dir = signalDirectionLabel(analysis.direction, analysis.confidence);
    const odds = resolveLevelHitOdds(analysis, debateTurns);
    const lines: string[] = [];
    const titleBits = [`**${dir}**`, `**${analysis.confidence ?? '—'}**`];
    if (typeof analysis.probability === 'number') titleBits.push(`${Math.round(analysis.probability)}%`);
    lines.push(`**Trading signal** · ${titleBits.join(' · ')}`);
    lines.push('');

    const summaryRows: string[][] = [];
    if (analysis.coinName) summaryRows.push(['Coin', analysis.coinName]);
    summaryRows.push(['Direction', dir]);
    summaryRows.push(['Confidence', analysis.confidence ?? '—']);
    if (typeof analysis.probability === 'number') summaryRows.push(['Probability', `${Math.round(analysis.probability)}%`]);
    if (analysis.grade) summaryRows.push(['Grade', analysis.grade]);
    if (typeof analysis.rrRatio === 'number') summaryRows.push(['R:R', fmtRiskReward(analysis.rrRatio, 1)]);
    lines.push(mdTable(['Field', 'Value'], summaryRows));
    lines.push('');

    lines.push('**Confidence**');
    lines.push(`> ${explainSignalConfidence(analysis)}`);
    lines.push('');

    const hit = (n?: number): string => (typeof n === 'number' ? `${n}%` : '—');
    const levelRows: string[][] = [];
    const entry = analysis.entryPoints?.[0]?.price;
    if (entry) levelRows.push(['Entry', `**${entry}**`, '—']);
    if (analysis.stopLoss) levelRows.push(['Stop Loss', `**${analysis.stopLoss}**`, hit(odds.sl)]);
    (analysis.takeProfit ?? []).slice(0, 3).forEach((tp, i) => {
        levelRows.push([`TP${i + 1}`, `**${tp.price}**`, hit(odds.tp[i])]);
    });
    if (levelRows.length > 0) {
        lines.push('**Levels**');
        lines.push(mdTable(['Level', 'Price', 'Hit'], levelRows));
        lines.push('');
    }

    const invalidation = formatInvalidationLine(analysis);
    if (invalidation) {
        lines.push('**Invalidation**');
        lines.push(invalidation);
        lines.push('');
    }

    const why = extractSignalStrategyText(analysis, debateTurns);
    if (why) {
        lines.push('**Why**');
        lines.push(why);
        lines.push('');
    }

    return lines.join('\n').trim();
};

/** Account % at `leverage` for the move from entry to a level. */
export const leveragedMovePercent = (
    entryPrice: string | undefined,
    levelPrice: string | undefined,
    leverage: number,
    kind: 'loss' | 'gain',
): string => {
    const entry = parsePrice(entryPrice || '');
    const level = parsePrice(levelPrice || '');
    if (!Number.isFinite(entry) || !Number.isFinite(level) || entry <= 0 || !(leverage > 0)) return '';
    const pct = (Math.abs(entry - level) / entry) * leverage * 100;
    const body = `${pct.toFixed(1)}%`;
    return kind === 'loss' ? `-${body}` : `+${body}`;
};

export const recalculateAnalysisMetrics = (analysis: TradeAnalysis, leverage: number): TradeAnalysis => {
    if (!analysis) return sanitizeTradeAnalysis(null);

    // This recomputes DISPLAY MATH on an analysis the pipeline has already
    // parsed, gated and adjusted. Re-parsing it here rebuilt the object from
    // the schema's field list, which silently deleted the app-owned fields
    // attached after the boundary (riskVeto, positionSize, sessionGuard, the
    // plan-amendment trail) and re-derived confidence from probability —
    // undoing a gate cap or a soft-Avoid rescue one step before the render.
    // Boundary parsing belongs at the model edge (see analysisResultProcessor
    // :321); this stays a clone.
    const newAnalysis = JSON.parse(JSON.stringify(analysis)) as TradeAnalysis;
    // The boundary parser used to guarantee these shapes; a clone does not,
    // and the math below maps over them. A stored row missing one must degrade
    // to "nothing to recalculate", not throw inside a profile-load loop.
    if (!Array.isArray(newAnalysis.entryPoints)) newAnalysis.entryPoints = [];
    if (!Array.isArray(newAnalysis.takeProfit)) newAnalysis.takeProfit = [];

    // Get Base Entry Price
    const entryPriceStr = newAnalysis.entryPoints?.[0]?.price;
    const entryPrice = parsePrice(entryPriceStr);
    const isLong = newAnalysis.direction === 'Long';
    const isShort = newAnalysis.direction === 'Short';

    // Only calculate if we have a valid entry price and direction
    if (!isNaN(entryPrice) && entryPrice > 0 && (isLong || isShort)) {

        // 1. Recalculate Stop Loss Percentage
        const slPriceStr = newAnalysis.stopLoss;
        const slPrice = parsePrice(slPriceStr);

        if (!isNaN(slPrice)) {
            // An inverted SL (wrong side of entry) must not fabricate a
            // plausible-looking risk / R:R — it would sail through the
            // probability gate instead of being flagged. Zero the R:R so the
            // gate clamps down; keep the display percentage absolute.
            const slOnCorrectSide = isLong ? slPrice < entryPrice : slPrice > entryPrice;
            if (!slOnCorrectSide) {
                newAnalysis.rrRatio = 0;
            }
            const slPct = leveragedMovePercent(entryPriceStr, slPriceStr, leverage, 'loss');
            if (slPct) newAnalysis.stopLossPercentage = slPct;
            // Keep the UNLEVERAGED move alongside the leveraged display. The
            // price-parsed branch used to overwrite `stopLossPercentage` with
            // the leveraged number while `originalStopLossPercentage` kept
            // whatever stale value the model had stated; if the SL later
            // became unparseable (user edits a range/annotation), the
            // fallback leg below multiplies `originalStopLossPercentage` by
            // leverage again — double compounding. Re-stash the raw move
            // every time it is computed from an actual price.
            if (!isNaN(slPrice) && entryPrice > 0) {
                newAnalysis.originalStopLossPercentage =
                    `${((Math.abs(entryPrice - slPrice) / entryPrice) * 100).toFixed(1)}`;
            }
        } else if (newAnalysis.originalStopLossPercentage) {
            const numericSL = parseFloat(newAnalysis.originalStopLossPercentage);
            if (!isNaN(numericSL)) {
                const leveragedSL = numericSL * leverage;
                newAnalysis.stopLossPercentage = `-${Math.abs(leveragedSL).toFixed(1)}%`;
            }
        }

        // 2. Recalculate Take Profit Percentages
        const validTakeProfits: number[] = [];

        if (Array.isArray(newAnalysis.takeProfit)) {
            newAnalysis.takeProfit = newAnalysis.takeProfit.map((tp: any) => {
                const newTp = { ...tp };
                const tpPrice = parsePrice(newTp.price);

                if (!isNaN(tpPrice)) {
                    validTakeProfits.push(tpPrice);
                    const tpPct = leveragedMovePercent(entryPriceStr, newTp.price, leverage, 'gain');
                    if (tpPct) newTp.percentage = tpPct;
                    // Same double-compounding guard as the SL leg: stash the
                    // UNLEVERAGED move in `originalPercentage` whenever it is
                    // recomputed from a parseable price, so a later pass that
                    // can no longer parse the price scales from the raw move
                    // instead of multiplying the already-leveraged
                    // `percentage` by leverage again.
                    if (entryPrice > 0) {
                        newTp.originalPercentage =
                            `${((Math.abs(tpPrice - entryPrice) / entryPrice) * 100).toFixed(1)}`;
                    }
                } else {
                    const originalTP = newTp.originalPercentage || newTp.percentage;
                    if (originalTP) {
                        if (!newTp.originalPercentage) {
                            newTp.originalPercentage = originalTP;
                        }
                        const numericTP = parseFloat(originalTP);
                        if (!isNaN(numericTP)) {
                            const leveragedTP = numericTP * leverage;
                            newTp.percentage = `+${Math.abs(leveragedTP).toFixed(1)}%`;
                        }
                    }
                }
                return newTp;
            });
        }

        // 3. Calculate Risk/Reward Ratio (R:R) — skipped when the SL was
        // flagged inverted above (rrRatio stays 0 so the gate clamps down).
        // Defined once in utils/riskReward so the card, the proposal tool and
        // the journal can no longer disagree on the same trade.
        if (!isNaN(slPrice) && validTakeProfits.length > 0 && newAnalysis.rrRatio !== 0) {
            const ratio = plannedRiskReward({
                entry: entryPrice,
                stopLoss: slPrice,
                takeProfits: validTakeProfits,
            });
            if (ratio > 0) newAnalysis.rrRatio = ratio;
        }
    }

    return newAnalysis;
};

/**
 * The one token→character ratio in this file.
 *
 * `truncateTextToTokens` and `truncateJsonSafely` each declared their own
 * `const CHARS_PER_TOKEN = 4`. Same fact, twice, in the same module — and the
 * consequence was sharper than a duplication usually is: `truncateJsonSafely`
 * FALLS BACK to `truncateTextToTokens` when its input is not parseable JSON,
 * so one and the same string could be cut to two different budgets depending
 * only on whether it happened to parse. Retuning the ratio would have made
 * that divergence appear for no reason anyone could see.
 */
const CHARS_PER_TOKEN = 4;

// Safe default: 4000 tokens (approx 16k chars) is generally safe for Groq/Llama inputs
export const truncateTextToTokens = (text: string, maxTokens: number = 4000): string => {
    if (!text) return "";
    const maxChars = maxTokens * CHARS_PER_TOKEN;

    if (text.length <= maxChars) return text;

    console.warn(`Text exceeded ${maxTokens} tokens. Truncating to ${maxChars} chars...`);
    // Named facts, not a label: a note that says only "truncated" tells the
    // seat nothing about how much is missing, and the legend this app shows is
    // built by reading these back.
    return text.slice(0, maxChars) + '\n' + clipNote({
        source: 'context memory', kept: maxChars, total: text.length,
    });
};

/**
 * Truncate a JSON string safely without corrupting the structure.
 *
 * The naive `truncateTextToTokens` does a hard `text.slice(0, maxChars)` which
 * cuts JSON mid-token, producing unparseable output that the moderator cannot read.
 *
 * This function instead:
 * 1. Parses the JSON
 * 2. Truncates long string values (especially `thoughtProcess`)
 * 3. Drops trailing array elements if still over budget
 * 4. Re-serializes — always valid JSON
 *
 * If parsing fails (not JSON), falls back to safe text truncation.
 */
export const truncateJsonSafely = (jsonText: string, maxTokens: number = 4000): string => {
    if (!jsonText) return "";
    const maxChars = maxTokens * CHARS_PER_TOKEN;

    if (jsonText.length <= maxChars) return jsonText;

    let parsed: any;
    try {
        parsed = JSON.parse(jsonText);
    } catch {
        // Not valid JSON — fall back to text truncation
        console.warn('[truncateJsonSafely] Input is not valid JSON, falling back to text truncation');
        return truncateTextToTokens(jsonText, maxTokens);
    }

    // Truncate long string values (especially thoughtProcess)
    const MAX_STRING_LEN = 2000;
    const truncateStrings = (obj: any): any => {
        if (typeof obj === 'string') {
            return obj.length > MAX_STRING_LEN
                ? obj.slice(0, MAX_STRING_LEN) + ' '
                    + clipNote({ source: 'string value', kept: MAX_STRING_LEN, total: obj.length })
                : obj;
        }
        if (Array.isArray(obj)) {
            // Drop trailing elements if we're still over budget
            let arr = obj.map(truncateStrings);
            const serialized = JSON.stringify(arr);
            if (serialized.length > maxChars && arr.length > 2) {
                // Keep first and last elements, drop middle
                const keepCount = Math.max(2, Math.floor(arr.length * 0.5));
                arr = [...arr.slice(0, keepCount), clipNote({
                    source: 'array', kept: keepCount, total: arr.length, unit: 'items',
                })];
            }
            return arr;
        }
        if (obj && typeof obj === 'object') {
            const result: any = {};
            for (const [key, value] of Object.entries(obj)) {
                result[key] = truncateStrings(value);
            }
            return result;
        }
        return obj;
    };

    try {
        const truncated = truncateStrings(parsed);
        const result = JSON.stringify(truncated);
        if (result.length > maxChars) {
            // Still too long — truncate the final string safely at a JSON boundary
            console.warn(`[truncateJsonSafely] Still ${result.length} chars after structural truncation, doing final cut`);
            return truncateTextToTokens(result, maxTokens);
        }
        return result;
    } catch (e) {
        console.error('[truncateJsonSafely] Failed to re-serialize:', e);
        return truncateTextToTokens(jsonText, maxTokens);
    }
};

/**
 * Clamp a probability value to the Gate's confidence cap.
 *
 * The Gate produces a `confidenceCap` (0-1) based on data integrity, pattern memory,
 * HTF/LTF conflict, and volume context. The moderator can emit any probability,
 * but it should never exceed the gate cap — this enforces that in code.
 *
 * Also applies R:R grade thresholds as a secondary clamp.
 */
export const clampProbabilityToGate = (
    probability: number,
    confidenceCap: number, // 0-1 (e.g., 0.65 = 65%)
    rrRatio?: number
): { probability: number; wasClamped: boolean; reason?: string } => {
    let clamped = probability;
    let wasClamped = false;
    let reason: string | undefined;

    // 0. Probability is a percentage in [0, 100]. Both gates below only clamp
    // DOWN, so a negative (or >100) input used to pass through untouched and
    // reach the UI as e.g. "-12% confidence". Floor and cap first.
    if (!Number.isFinite(clamped) || clamped < 0) {
        clamped = 0;
        wasClamped = true;
        reason = 'Clamped to 0% (negative probability)';
    } else if (clamped > 100) {
        clamped = 100;
        wasClamped = true;
        reason = 'Clamped to 100%';
    }

    // 1. Gate cap
    const gateCapPercent = confidenceCap * 100;
    if (clamped > gateCapPercent) {
        clamped = gateCapPercent;
        wasClamped = true;
        reason = `Clamped to Gate cap (${gateCapPercent.toFixed(1)}%)`;
    }

    // 2. R:R grade thresholds (only clamp down, never up)
    if (rrRatio !== undefined) {
        if (rrRatio < 1.2 && clamped > 54) {
            clamped = 54;
            wasClamped = true;
            reason = `Clamped to R:R<1.2 threshold (54%)`;
        } else if (rrRatio < 1.5 && clamped > 69) {
            clamped = 69;
            wasClamped = true;
            reason = `Clamped to R:R<1.5 threshold (69%)`;
        }
    }

    return { probability: Math.round(clamped * 10) / 10, wasClamped, reason };
};

/** The ONE confidence-string downgrade rule.
 *
 * A clamped probability and a confidence WORD that still says "High" is a
 * verdict that contradicts itself on the same card, so every path that clamps
 * must re-tier the label on the same thresholds. Both the pipeline's finalizer
 * and `present_trade`'s gate stamp call this — the two copies used to drift by
 * one threshold and the journal disagreed with the card.
 *
 * `'Avoid'` is a DECISION, not a confidence tier, so it is never rewritten: the
 * rule only ever walks High→Medium→Low. */
export type ConfidenceLabel = 'High' | 'Medium' | 'Low' | 'Avoid';

/** The word a probability earns. Same floors the one-step version used, so a
 *  label only ever moves when the number genuinely crosses a band. */
const confidenceBand = (probability: number): ConfidenceLabel =>
    probabilityToConfidence(probability);

/**
 * Stamp the word onto the number that survived the gate cap.
 *
 * This used to walk ONE step (High→Medium) however far the clamped probability
 * sat below the Medium floor, because the inline if/else in the finalizer did
 * exactly that and the extraction preserved it byte-for-byte. The result was a
 * verdict saying "Medium" over a 34% number — the label and the probability
 * disagreed in the same field, and a trader reading the word acted on a
 * confidence the gate had already refused.
 *
 * It is still NOT free to upgrade. A seat that answered "Low" and was right to
 * — the band is a ceiling on the word, never a reason to promote it.
 */
export const downgradeConfidenceForProbability = (
    probability: number,
    confidence: ConfidenceLabel,
): ConfidenceLabel => {
    // 'Avoid' is a veto, not a rung: it means "do not take this trade", and a
    // probability says nothing about that. The one-step version left it alone;
    // so does this.
    if (confidence === 'Avoid') return 'Avoid';
    const RANK: Record<ConfidenceLabel, number> = { Low: 0, Medium: 1, High: 2, Avoid: -1 };
    const band = confidenceBand(probability);
    return RANK[band] < RANK[confidence] ? band : confidence;
};
