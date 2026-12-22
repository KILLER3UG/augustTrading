/**
 * captureRedaction — the privacy half of the training-corpus recorder.
 *
 * Moved out of `trainingCapture.ts` so `decisionEvidence.ts` can redact a
 * captured snapshot without importing the recorder (and without a cycle).
 * `trainingCapture.ts` re-exports every symbol here, so existing importers
 * keep their import site.
 *
 * Pure: no DOM, storage or network (`check:boundaries`).
 *
 * The clipping sanitiser below (`sanitizeValue`) is the tool-ARGUMENT
 * sanitiser: it truncates long strings and deep objects on purpose, which is
 * fine for an argument digest and CORRUPTS an evidence snapshot. Snapshots go
 * through `decisionEvidence.redactEvidenceSnapshot`, which redacts secrets
 * recursively and never clips.
 */

export interface CapturedToolStep {
    name: string;
    args: Record<string, unknown>;
    ok: boolean;
}

/** Field names whose VALUE is never stored, whatever it holds. */
export const SECRET_KEY_RE = /(?:api[_-]?key|secret|token|password|passwd|authorization|bearer|private[_-]?key|cookie)/i;
/** Secret-looking VALUES inside free text (`sk-…`, `Bearer …`, `ghp_…`, `AIza…`). */
export const SECRET_VALUE_RE = /\b(?:sk-[a-zA-Z0-9_-]{12,}|Bearer\s+[a-zA-Z0-9._-]{10,}|gh[opusr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|eyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]+|AIza[0-9A-Za-z_-]{20,})\b/g;

/** The value of a key-bearing URL parameter: `?apikey=…`. */
const SECRET_PARAM_RE = /([?&](?:api[_-]?key|key|token|access[_-]?token|secret|signature|password)=)[^&#\s"'<>]+/gi;

export const redactSensitiveText = (text: string): string =>
    String(text ?? '').replace(SECRET_PARAM_RE, '$1[REDACTED]').replace(SECRET_VALUE_RE, '[REDACTED]');

/** Deep, CLIPPING sanitiser for tool arguments (depth 3, 12 items, 16 keys,
 *  300 chars). Never use it on an evidence snapshot — clipping makes a
 *  partial snapshot look complete. */
export const sanitizeValue = (value: unknown, depth = 0): unknown => {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
        const clean = redactSensitiveText(value);
        return clean.length > 300 ? `${clean.slice(0, 300)}…` : clean;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (depth >= 3) return '[clipped]';
    if (Array.isArray(value)) return value.slice(0, 12).map(item => sanitizeValue(item, depth + 1));
    if (typeof value === 'object') {
        const out: Record<string, unknown> = {};
        let count = 0;
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            if (count >= 16) break;
            out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : sanitizeValue(v, depth + 1);
            count += 1;
        }
        return out;
    }
    return String(value).slice(0, 120);
};

export const sanitizeToolTrajectory = (
    steps: readonly CapturedToolStep[] | undefined,
): CapturedToolStep[] =>
    (steps ?? [])
        .filter(s => s && typeof s.name === 'string' && s.name.trim().length > 0)
        .slice(-24)
        .map(s => ({
            name: s.name.trim().slice(0, 64),
            args: (sanitizeValue(s.args ?? {}, 0) as Record<string, unknown>) ?? {},
            ok: s.ok === true,
        }));
