/**
 * Analysis utilities.
 *
 * sanitizeTradeAnalysis is a thin wrapper over the zod-based AI boundary
 * parser in schemas/tradeAnalysis.ts (lenient coercion + semantic fixups).
 * All shape validation and business rules (direction synonyms, probability/
 * confidence coupling, price cleaning, family fallback, legacy bridging)
 * live there and are covered by tests/tradeAnalysisSchema.test.ts.
 */

import { TradeAnalysis, ConfidenceCalibration } from '../types';
import { parseTradeAnalysis } from '../schemas/tradeAnalysis';
import { fmtRiskReward, plannedRiskReward } from './riskReward';
import { clipNote } from './harnessMarks';
import { FAMILY_UI_DATA } from '../constants/models';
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
 * `truncateTextToTokens` is its only reader. Keep the ratio declared once so a
 * future truncation helper cannot quietly introduce a second, divergent
 * budget for the same text.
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
