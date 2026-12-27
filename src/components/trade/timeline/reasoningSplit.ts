import { splitReasoningAroundTools } from '../../../utils/traceText';

interface CachedSplit {
    reasoning: string;
    segs: string[];
}

const reasoningSplits = new Map<string, CachedSplit>();
const REASONING_SPLIT_CACHE_CAP = 64;

/** The reasoning cut where a tool ran. It arrives a word at a time and only grows, so only the last piece is cut again. */
export const splitReasoningIncremental = (id: string, reasoning: string): string[] => {
    const cached = reasoningSplits.get(id);
    if (cached && cached.reasoning === reasoning) return cached.segs;
    let prefix: string[] = [];
    let tail = reasoning;
    if (cached && reasoning.startsWith(cached.reasoning)) {
        prefix = cached.segs.slice(0, -1);
        tail = (cached.segs[cached.segs.length - 1] ?? '') + reasoning.slice(cached.reasoning.length);
    }
    const segs = [...prefix, ...splitReasoningAroundTools(tail)];
    if (reasoningSplits.size >= REASONING_SPLIT_CACHE_CAP) {
        const oldest = reasoningSplits.keys().next().value;
        if (oldest !== undefined) reasoningSplits.delete(oldest);
    }
    reasoningSplits.set(id, { reasoning, segs });
    return segs;
};
