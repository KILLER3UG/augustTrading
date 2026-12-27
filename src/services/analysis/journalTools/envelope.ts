/** The answer every journal tool gives: the same shape as the market tools, marked as measured history. */
import type { MarketToolEnvelope } from '../marketTools';

/** Fewer closed trades than this prove nothing, so no rate is quoted. The quick stats tool uses the same limit. */
export const MIN_RATE_SAMPLE = 5;

type JournalToolEnvelope<T = unknown> = Omit<MarketToolEnvelope<T>, 'checkedAt'> & { checkedAt?: string };

interface JournalEnvelopeConfig {
    tool: string;
    asofMs: number;
    symbol: string;
    params: Record<string, unknown>;
    barsUsed: number;
    notes: string[];
    withCheckedAt?: boolean;
    /** Without values the answer counts as unavailable, even when no reason is given. */
    requiresValues?: boolean;
    /** Added at the end, beside the values. */
    extra?: Record<string, unknown>;
}

export const journalEnvelope = (config: JournalEnvelopeConfig) =>
    (values: unknown, summary: string, reason?: string): string => {
        const envelope: JournalToolEnvelope = {
            tool: config.tool,
            asof: config.asofMs,
            ...(config.withCheckedAt ? { checkedAt: new Date(config.asofMs).toISOString() } : {}),
            symbol: config.symbol,
            tf: 'journal',
            params: config.params,
            data_quality: {
                available: (config.requiresValues ? values !== null : true) && reason === undefined,
                bars_used: config.barsUsed,
                notes: config.notes,
                ...(reason !== undefined ? { reason } : {}),
            },
            values,
            distances_atr: {},
            evidence_level: 'documented',
            one_line_summary: config.requiresValues
                ? (values === null ? (reason ?? 'unavailable') : summary)
                : (reason ?? summary),
            ...(config.extra ?? {}),
        };
        return JSON.stringify(envelope);
    };
