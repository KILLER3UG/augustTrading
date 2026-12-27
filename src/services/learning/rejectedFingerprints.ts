/**
 * What the trader has refused: a memory or skill they undid, or a proposal they rejected. Whatever writes such things
 * on its own looks here first, so the same suggestion does not come back in a later session.
 *
 * A refusal is matched on what it says, not on when it was made or by which model.
 */

import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { getActiveUsername } from '../../utils/activeUser';

const KEY_PREFIX = 'rejected_fingerprints_v1_';
export { KEY_PREFIX as REJECTED_FINGERPRINT_KEY_PREFIX };
const MAX_FINGERPRINTS = 200;
const PROVENANCE_TEXT_MAX = 500;
const MAX_OBSERVED_OUTCOMES = 8;

const capText = (value: string | undefined): string =>
    typeof value === 'string' ? value.slice(0, PROVENANCE_TEXT_MAX) : '';

export type RejectedSource = 'user_undo' | 'proposal_reject' | 'background_skip';

/**
 * Why something was refused or changed, and which model proposed it.
 *
 * This is never part of the fingerprint. If it were, the same rule with another reason would look new and get past
 * the refusal.
 */
export interface Provenance {
    rationale?: string;
    observedOutcome?: string;
    /** Everything seen each time it was refused, oldest first. */
    observedOutcomes?: string[];
    modelId?: string;
    recordedAt: string;
}

export type ProvenanceInput = Partial<Omit<Provenance, 'recordedAt'>> & { recordedAt?: string };

export interface RejectedFingerprintRow {
    fingerprint: string;
    source: RejectedSource;
    /** Shown to the trader. Not used for matching. */
    label: string;
    at: string;
    provenance?: Provenance;
}

/** Cuts long texts and fills in the time. */
export const resolveProvenance = (prov?: ProvenanceInput): Provenance | undefined => {
    if (!prov || typeof prov !== 'object') return undefined;
    return {
        rationale: capText(prov.rationale) || undefined,
        observedOutcome: capText(prov.observedOutcome) || undefined,
        modelId: prov.modelId,
        recordedAt: prov.recordedAt ?? new Date().toISOString(),
    };
};

/**
 * When the same thing is refused again, the first time and model stay, unless a new model is named. What was seen is
 * added to the list. Texts are cut here too, because old saved ones can be longer.
 */
const mergeProvenance = (previous: Provenance | undefined, next: Provenance | undefined): Provenance | undefined => {
    if (!previous && !next) return undefined;
    const outcomes = [...(previous?.observedOutcomes ?? [])];
    if (previous?.observedOutcome) outcomes.push(previous.observedOutcome);
    if (next?.observedOutcome && next.observedOutcome !== previous?.observedOutcome) outcomes.push(next.observedOutcome);
    const observedOutcomes = [...new Set(outcomes.map(capText).filter(Boolean))].slice(-MAX_OBSERVED_OUTCOMES);
    const rationale = capText(next?.rationale || previous?.rationale);
    const observedOutcome = capText(next?.observedOutcome || previous?.observedOutcome);
    const modelId = next?.modelId || previous?.modelId;
    return {
        recordedAt: previous?.recordedAt ?? next?.recordedAt ?? new Date().toISOString(),
        ...(modelId ? { modelId } : {}),
        ...(rationale ? { rationale } : {}),
        ...(observedOutcome ? { observedOutcome } : {}),
        ...(observedOutcomes.length ? { observedOutcomes } : {}),
    };
};

interface RejectedBlob {
    version: 1;
    rows: RejectedFingerprintRow[];
}

/** FNV-1a. Two texts could share a hash, but then a suggestion is held back and nothing is written. */
export const hashRejectionText = (text: string): string => {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
};

/** Other spacing or capitals do not make a new rule. */
export const normalizeRejectionText = (text: string): string =>
    String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** The one way to make a fingerprint, so all writers match each other. */
export const rejectionFingerprint = (parts: {
    kind: string;
    target?: string;
    content: string;
}): string => {
    const kind = normalizeRejectionText(parts.kind);
    const target = normalizeRejectionText(parts.target ?? '');
    const content = normalizeRejectionText(parts.content);
    return `${kind}:${target}:${hashRejectionText(content)}`;
};

/** Throws when the saved list is damaged or cannot be read. An empty list would let every refused rule come back. */
const readBlob = async (username: string): Promise<RejectedBlob> => {
    const raw = await getPreferenceObject<Partial<RejectedBlob>>(`${KEY_PREFIX}${username}`);
    if (!raw) return { version: 1, rows: [] };
    if (!Array.isArray(raw.rows)) {
        throw new Error(`rejected fingerprint store for "${username}" is degraded: rows is not an array`);
    }
    return {
        version: 1,
        rows: raw.rows.filter(r => r && typeof r.fingerprint === 'string' && typeof r.at === 'string'),
    };
};

const writeBlob = async (username: string, blob: RejectedBlob): Promise<void> => {
    await setPreferenceObject(`${KEY_PREFIX}${username}`, blob);
};

/** Refusing the same thing again updates its entry. The oldest entry goes when the list is full. */
export const recordRejectedFingerprint = async (
    parts: { kind: string; target?: string; content: string },
    source: RejectedSource,
    label: string,
    username = getActiveUsername() || 'default',
    options?: { provenance?: ProvenanceInput },
): Promise<string> => {
    const fingerprint = rejectionFingerprint(parts);
    const blob = await readBlob(username);
    const existingIndex = blob.rows.findIndex(r => r.fingerprint === fingerprint);
    const provenance = mergeProvenance(blob.rows[existingIndex]?.provenance, resolveProvenance(options?.provenance));
    const row: RejectedFingerprintRow = {
        fingerprint,
        source,
        label: String(label ?? '').slice(0, 200),
        at: new Date().toISOString(),
        ...(provenance ? { provenance } : {}),
    };
    if (existingIndex >= 0) blob.rows[existingIndex] = row;
    else blob.rows.push(row);
    while (blob.rows.length > MAX_FINGERPRINTS) blob.rows.shift();
    await writeBlob(username, blob);
    return fingerprint;
};

export interface RejectionReadState {
    rejected: boolean;
    /** The list could not be read, so `rejected` says nothing. Do not take this as "not refused". */
    degraded: boolean;
    error?: string;
}

export const readRejectionState = async (
    parts: { kind: string; target?: string; content: string },
    username = getActiveUsername() || 'default',
): Promise<RejectionReadState> => {
    const fingerprint = rejectionFingerprint(parts);
    try {
        const blob = await readBlob(username);
        return { rejected: blob.rows.some(r => r.fingerprint === fingerprint), degraded: false };
    } catch (e) {
        return { rejected: false, degraded: true, error: e instanceof Error ? e.message : String(e) };
    }
};

/** Throws when the list cannot be read, so a caller cannot mistake that for "not refused". */
export const isRejectedFingerprint = async (
    parts: { kind: string; target?: string; content: string },
    username = getActiveUsername() || 'default',
): Promise<boolean> => {
    const state = await readRejectionState(parts, username);
    if (state.degraded) {
        throw new Error(`rejected fingerprint store is degraded: ${state.error ?? 'unreadable'}`);
    }
    return state.rejected;
};

export const listRejectedFingerprints = async (
    username = getActiveUsername() || 'default',
): Promise<RejectedFingerprintRow[]> => (await readBlob(username)).rows;
