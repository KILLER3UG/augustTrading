/**
 * The market reading a plan was built on, kept next to the plan so the pair can be learned from.
 *
 * Only the exact tools below count. A reading is kept whole or not at all: a shortened one would look complete.
 * An empty value stays empty and never becomes 0.
 */

import { AMT_TOOL_NAMES } from '../../trade/amtVisualCore';
import { parseMcpToolName } from '../../../utils/mcpClientCore';
import { isRecord } from '../../../utils/isRecord';
import { isDataUnavailable } from '../../../utils/harnessMarks';
import { redactSensitiveText, SECRET_KEY_RE } from './redactSecrets';

/** The order-flow signal tool. Its result is a `CsmfSignalContext`. */
export const CSMF_TOOL_NAMES: readonly string[] = ['alpha_symbol_signal'];

export interface CapturedEvidence {
    kind: 'amt' | 'csmf';
    /** The tool name as the model called it. */
    tool: string;
    symbol: string | null;
    /** The whole tool result, secrets removed. */
    snapshot: Record<string, unknown>;
}

export const MAX_EVIDENCE_PER_TURN = 6;
/** A reading longer than this many characters is left out. */
export const MAX_EVIDENCE_SNAPSHOT_CHARS = 12_000;

const REDACTED = '[REDACTED]';

/** Accepts the bare tool name or `mcp__<server>__<tool>`. The name must match exactly. */
const resolveTool = (name: string): { kind: 'amt' | 'csmf' } | null => {
    const raw = typeof name === 'string' ? name.trim() : '';
    if (!raw) return null;
    const parsed = parseMcpToolName(raw);
    const slug = parsed ? parsed.toolSlug : raw;
    if (AMT_TOOL_NAMES.includes(slug)) return { kind: 'amt' };
    if (CSMF_TOOL_NAMES.includes(slug)) return { kind: 'csmf' };
    return null;
};

/** Replaces secrets at any depth and leaves everything else as it was. */
export const redactEvidenceSnapshot = (value: unknown): unknown => {
    if (typeof value === 'string') return redactSensitiveText(value);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => redactEvidenceSnapshot(item));
    const out: Record<string, unknown> = {};
    // A header names its secret next to it: { name: 'X-Api-Key', value: '…' }.
    const pairName = (value as Record<string, unknown>).name;
    const secretPair = typeof pairName === 'string' && SECRET_KEY_RE.test(pairName);
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        // Plain assignment of a key named `__proto__` would change the object's prototype instead of storing it.
        Object.defineProperty(out, key, {
            value: SECRET_KEY_RE.test(key) || (secretPair && key === 'value' && typeof v === 'string') ? REDACTED : redactEvidenceSnapshot(v),
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return out;
};

/** A tool can answer `ok: true` and still have no data, so `ok` alone is not enough. */
const isErrorOrUnavailable = (obj: Record<string, unknown>): boolean => {
    if (obj.available === false) return true;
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

/** The auction snapshot calls the coin `asset` and the order-flow signal calls it `symbol`. */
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

/** Null when the tool is not one of ours, failed, had no data, or answered with too much. */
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

/** Keeps the last reading per tool and coin, and at most `MAX_EVIDENCE_PER_TURN` of them, newest last. */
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
