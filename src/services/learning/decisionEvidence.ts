/**
 * decisionEvidence — the EVIDENCE half of the training-corpus recorder: the
 * tool result a plan was actually built on, kept so an exported verified
 * trajectory is a real (snapshot -> plan) pair instead of a plan with a tool
 * name attached.
 *
 * Pure: no DOM, storage or network (`check:boundaries`).
 *
 * THREE RULES, and each is a way a corpus starts lying without them:
 *  1. EXACT TOOL NAMES. The AMT snapshot tools (`amt_auction_snapshot`,
 *     `august_offline_amt_snapshot` — the same list `amtVisualCore` owns) and
 *     the CSMF signal tool (`alpha_symbol_signal`), bare or under the
 *     `mcp__<server>__<tool>` prefix. The tool slug after the prefix must be
 *     one of them EXACTLY: `my_amt_auction_snapshot_v2` is not the snapshot.
 *  2. WHOLE OR NOTHING. The text must parse as a JSON OBJECT, must not be an
 *     error / unavailable result, and the serialized snapshot must fit the
 *     size ceiling. Over it, the answer is null — never a clipped object that
 *     looks complete.
 *  3. REDACT, NEVER CLIP. Secrets are redacted recursively with the same
 *     helpers the tool-argument sanitiser uses, and NOTHING is truncated: a
 *     clipped snapshot is a corrupted one. A null field stays null — never 0.
 */

import { AMT_TOOL_NAMES } from '../trade/amtVisualCore';
import { parseMcpToolName } from '../../utils/mcpClientCore';
import { isRecord } from '../../utils/isRecord';
import { isDataUnavailable } from '../../utils/harnessMarks';
import { redactSensitiveText, SECRET_KEY_RE } from './captureRedaction';

/** The CSMF signal tool slug (`QUANT_ENGINE_MCP_TOOL_SLUGS` in
 *  `deskTools/definitions.ts`; its JSON shape is `CsmfSignalContext` in
 *  `services/trade/csmfGateCore.ts`). */
export const CSMF_TOOL_NAMES: readonly string[] = ['alpha_symbol_signal'];

/** One evidence snapshot, as stored on a capture record and exported. */
export interface CapturedEvidence {
    kind: 'amt' | 'csmf';
    /** The tool name as it arrived (bare or MCP-prefixed), trimmed. */
    tool: string;
    /** The symbol the snapshot is about, or null when it names none. */
    symbol: string | null;
    /** The parsed tool result, secrets redacted, nothing clipped. */
    snapshot: Record<string, unknown>;
}

/** At most this many evidence snapshots are kept per turn. */
export const MAX_EVIDENCE_PER_TURN = 6;
/** One snapshot's serialized ceiling, in characters. Over it the snapshot is
 *  DROPPED (null), never clipped: a truncated snapshot reads as complete. */
export const MAX_EVIDENCE_SNAPSHOT_CHARS = 12_000;

const REDACTED = '[REDACTED]';

/** The canonical tool name behind a raw payload name: the name itself when
 *  bare, the tool slug when MCP-prefixed (`mcp__<server>__<tool>`). Anything
 *  that is not exactly one of the accepted names returns null. */
const resolveTool = (name: string): { kind: 'amt' | 'csmf' } | null => {
    const raw = typeof name === 'string' ? name.trim() : '';
    if (!raw) return null;
    const parsed = parseMcpToolName(raw);
    const slug = parsed ? parsed.toolSlug : raw;
    if (AMT_TOOL_NAMES.includes(slug)) return { kind: 'amt' };
    if (CSMF_TOOL_NAMES.includes(slug)) return { kind: 'csmf' };
    return null;
};

/** Redact secrets recursively, preserving every value verbatim (no clipping,
 *  no depth limit, nulls stay null). Array items and object keys are kept in
 *  order; only values whose KEY looks secret, and secret-looking text, are
 *  replaced. */
export const redactEvidenceSnapshot = (value: unknown): unknown => {
    if (typeof value === 'string') return redactSensitiveText(value);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => redactEvidenceSnapshot(item));
    const out: Record<string, unknown> = {};
    // A header pair names the secret beside it: { name: 'X-Api-Key', value: '…' }.
    const pairName = (value as Record<string, unknown>).name;
    const secretPair = typeof pairName === 'string' && SECRET_KEY_RE.test(pairName);
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        // defineProperty, not assignment: a payload keyed `__proto__` would
        // otherwise set the prototype instead of being kept as data.
        Object.defineProperty(out, key, {
            value: SECRET_KEY_RE.test(key) || (secretPair && key === 'value' && typeof v === 'string') ? REDACTED : redactEvidenceSnapshot(v),
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return out;
};

/** True when the parsed result says the tool failed or had no data. `ok:true`
 *  is not the right question: the desk returns a SHAPE with `available:false`
 *  and `ok:true` for an unreachable feed, and `DATA_UNAVAILABLE:` inside an
 *  ok result (`deskTools/digest.ts` › `unavailableDigest`). */
const isErrorOrUnavailable = (obj: Record<string, unknown>): boolean => {
    if (obj.available === false) return true;
    // `marketTools.ts` › `refusalEnvelope` nests the flag.
    if (isRecord(obj.data_quality) && obj.data_quality.available === false) return true;
    if (obj.ok === false) return true;
    if (typeof obj.unavailableReason === 'string' && obj.unavailableReason.trim()) return true;
    if (typeof obj.error === 'string' && obj.error.trim()) return true;
    if (obj.error === true) return true;
    const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
    return status === 'error' || status === 'failed' || status === 'unavailable';
};

const textOrNull = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
};

/** The snapshot's own symbol, read from the fields the tools actually use:
 *  the AMT snapshot names it `asset` (see `amtVisualCore` › `parseAmtVisual`),
 *  and the CSMF signal carries `symbol`. Nothing is invented when absent. */
const symbolFrom = (obj: Record<string, unknown>, kind: 'amt' | 'csmf'): string | null => {
    const candidates: unknown[] = kind === 'amt'
        ? [obj.asset, obj.symbol, obj.coin]
        : [obj.symbol, obj.asset, obj.coin];
    for (const candidate of candidates) {
        const s = textOrNull(candidate);
        if (s) return s.toUpperCase();
    }
    return null;
};

/**
 * Read one tool payload into evidence, or null when it is not an evidence
 * tool, is not a JSON object, is an error / unavailable result, or is larger
 * than the snapshot ceiling.
 */
export const evidenceFromPayload = (name: string, text: string): CapturedEvidence | null => {
    const resolved = resolveTool(name);
    if (!resolved) return null;
    if (typeof text !== 'string') return null;
    if (isDataUnavailable(text.trim())) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return null;
    }
    if (!isRecord(parsed)) return null;
    if (isErrorOrUnavailable(parsed)) return null;
    const snapshot = redactEvidenceSnapshot(parsed);
    if (!isRecord(snapshot)) return null;
    let serialized: string;
    try {
        // Both the snapshot as parsed and as stored must fit the ceiling: a
        // snapshot that is over it is DROPPED, never clipped.
        if (JSON.stringify(parsed).length > MAX_EVIDENCE_SNAPSHOT_CHARS) return null;
        serialized = JSON.stringify(snapshot);
    } catch {
        return null;
    }
    if (typeof serialized !== 'string' || serialized.length > MAX_EVIDENCE_SNAPSHOT_CHARS) return null;
    return {
        kind: resolved.kind,
        tool: name.trim().slice(0, 64),
        symbol: symbolFrom(snapshot, resolved.kind),
        snapshot,
    };
};

const evidenceKey = (e: CapturedEvidence): string => `${e.kind}::${e.symbol ?? ''}`;

/**
 * Normalise the evidence collected for one turn: redact each snapshot, keep
 * the LAST snapshot for each (kind, symbol) pair, and keep at most
 * `MAX_EVIDENCE_PER_TURN` of them (the most recent). Order is chronological
 * by each entry's last occurrence.
 */
export const normalizeEvidence = (
    evidence: readonly CapturedEvidence[] | undefined,
): CapturedEvidence[] => {
    if (!Array.isArray(evidence) || evidence.length === 0) return [];
    const kept: CapturedEvidence[] = [];
    for (const raw of evidence) {
        if (!raw || typeof raw !== 'object') continue;
        if (raw.kind !== 'amt' && raw.kind !== 'csmf') continue;
        if (!isRecord(raw.snapshot)) continue;
        const snapshot = redactEvidenceSnapshot(raw.snapshot);
        if (!isRecord(snapshot)) continue;
        const entry: CapturedEvidence = {
            kind: raw.kind,
            tool: typeof raw.tool === 'string' ? raw.tool.trim().slice(0, 64) : '',
            symbol: textOrNull(raw.symbol)?.toUpperCase() ?? null,
            snapshot,
        };
        const key = evidenceKey(entry);
        const existing = kept.findIndex(e => evidenceKey(e) === key);
        if (existing >= 0) kept.splice(existing, 1);
        kept.push(entry);
    }
    return kept.slice(-MAX_EVIDENCE_PER_TURN);
};
