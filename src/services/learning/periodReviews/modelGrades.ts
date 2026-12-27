/** Grades each model by how well its confidence matched what happened in the trades it worked on. */
import type { DebateTurn } from '../../../types/message';
import { AIProvider, TradeOutcome } from '../../../types/enums';
import type { LoggedTrade } from '../../../types/trade';

/** With fewer trades than this, a grade would be luck. */
const MIN_BRIER_SAMPLE = 3;

/** The chance of winning each confidence word stands for. ModelPerformanceService uses the same numbers. */
const CONFIDENCE_ANCHOR: Record<string, number> = { High: 0.70, Medium: 0.55, Low: 0.40 };

export interface PanelGradeRow {
    label: string;
    n: number;
    wins: number;
    winRate: number;
    /** How far its confidence was from the results (Brier): 0 is perfect, 0.25 a coin flip. Null with few trades. */
    brier: number | null;
    quality: 'good' | 'fair' | 'poor' | 'none';
}

/** One forecast: the chance given, and whether the trade won. */
interface Forecast {
    p: number;
    win: boolean;
}

/** The models that worked on a trade. Older trades name them in one field per provider. */
const contributingProviders = (t: LoggedTrade): string[] => {
    if (t.modelsUsed && Object.keys(t.modelsUsed).length > 0) return Object.keys(t.modelsUsed);
    const legacy: string[] = [];
    if (t.geminiModelUsed) legacy.push(AIProvider.GEMINI);
    if (t.deepseekModelUsed) legacy.push(AIProvider.DEEPSEEK);
    if (t.zhipuModelUsed) legacy.push(AIProvider.ZHIPU);
    if (t.groqModelUsed) legacy.push(AIProvider.GROQ);
    if (t.groqNewModelUsed) legacy.push(AIProvider.GROQ_NEW);
    if (t.groqAlt2ModelUsed) legacy.push(AIProvider.GROQ_ALT2);
    if (t.openrouterModelUsed) legacy.push(AIProvider.OPENROUTER);
    return legacy;
};

const brierOf = (rows: Forecast[]): number | null =>
    rows.length === 0 ? null : rows.reduce((s, r) => s + (r.p - (r.win ? 1 : 0)) ** 2, 0) / rows.length;

const brierQuality = (brier: number | null): PanelGradeRow['quality'] => {
    if (brier === null) return 'none';
    if (brier < 0.15) return 'good';
    return brier <= 0.25 ? 'fair' : 'poor';
};

const gradeRow = (label: string, scored: Forecast[], closedN: number, wins: number): PanelGradeRow => {
    const brier = scored.length >= MIN_BRIER_SAMPLE ? brierOf(scored) : null;
    return {
        label,
        n: closedN,
        wins,
        winRate: closedN > 0 ? (wins / closedN) * 100 : 0,
        brier,
        quality: brierQuality(brier),
    };
};

/**
 * The models' shared chance in an old debate, in percent, from the last CONVICTION line of each. It was never saved
 * with the trade, so it is worked out again from the transcript. Null when nobody gave one.
 */
const ensembleLineFromTranscript = (turns: DebateTurn[] | undefined): number | null => {
    if (!turns || turns.length === 0) return null;
    const seatTurns = turns.filter(t => t.speaker !== 'Moderator' && t.speaker !== 'System' && t.speaker !== 'Trader');
    if (seatTurns.length === 0) return null;
    const lastBySeat = new Map<string, number>();
    for (const turn of seatTurns) {
        const m = turn.text.match(/CONVICTION:\s*(\d{1,3})/i);
        if (!m) continue;
        lastBySeat.set(turn.speaker, Math.min(100, Math.max(0, parseInt(m[1], 10))));
    }
    if (lastBySeat.size === 0) return null;
    // Averaged as log-odds, the way the debate itself did it.
    const meanLogit = [...lastBySeat.values()].reduce((sum, conviction) => {
        const p = Math.min(99, Math.max(1, conviction)) / 100;
        return sum + Math.log(p / (1 - p));
    }, 0) / lastBySeat.size;
    return (1 / (1 + Math.exp(-meanLogit))) * 100;
};

/** One row per model, the one with the most trades first. */
export const gradeModels = (period: LoggedTrade[]): PanelGradeRow[] => {
    const seatScored = new Map<string, Forecast[]>();
    const seatClosed = new Map<string, { n: number; wins: number }>();
    for (const t of period) {
        const win = t.outcome === TradeOutcome.WIN;
        const anchor = CONFIDENCE_ANCHOR[t.analysis?.confidence || ''];
        for (const provider of contributingProviders(t)) {
            const sc = seatScored.get(provider) ?? [];
            if (anchor !== undefined) sc.push({ p: anchor, win });
            seatScored.set(provider, sc);
            const c = seatClosed.get(provider) ?? { n: 0, wins: 0 };
            c.n += 1;
            if (win) c.wins += 1;
            seatClosed.set(provider, c);
        }
    }
    return [...seatClosed.entries()]
        .map(([label, c]) => gradeRow(label, seatScored.get(label) ?? [], c.n, c.wins))
        .sort((a, b) => b.n - a.n);
};

/** Null when no trade has a saved chance of winning. */
export const gradeModerator = (period: LoggedTrade[]): PanelGradeRow | null => {
    const modScored: Forecast[] = [];
    for (const t of period) {
        const p = t.analysis?.probability;
        if (typeof p === 'number' && Number.isFinite(p) && p > 0) {
            modScored.push({ p: Math.min(100, Math.max(0, p)) / 100, win: t.outcome === TradeOutcome.WIN });
        }
    }
    return modScored.length > 0
        ? gradeRow('moderator (legacy)', modScored, modScored.length, modScored.filter(r => r.win).length)
        : null;
};

/** Null when no trade has an old debate with it. */
export const gradeEnsembleLine = (period: LoggedTrade[]): PanelGradeRow | null => {
    const lineScored: Forecast[] = [];
    for (const t of period) {
        const line = ensembleLineFromTranscript(t.debateTurns);
        if (line !== null) lineScored.push({ p: Math.min(99, Math.max(1, line)) / 100, win: t.outcome === TradeOutcome.WIN });
    }
    return lineScored.length > 0
        ? gradeRow('ensemble line (legacy)', lineScored, lineScored.length, lineScored.filter(r => r.win).length)
        : null;
};
