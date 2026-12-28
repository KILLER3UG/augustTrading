/** What the trader can do with a proposed change: approve, dismiss, undo it, or go back to an earlier version. */

import { PROMPT_REGISTRY } from '../../../constants/promptRegistry';
import { SelfChangeSchema } from '../../../schemas/selfChange';
import { getActiveUsername } from '../../../utils/activeUser';
import { devLog } from '../../../utils/devLog';
import { getPrompt, savePromptOverride } from '../../infrastructure/PromptOverrideService';
import type { ProvenanceInput } from '../../learning/rejectedFingerprints';
import { liveSelfChanges, writeSelfChange } from '../SelfChangeLedger';
import { rankVersions, updateVersion } from './measure';
import { closeProposal, loadState, saveState } from './store';
import { TARGET_PROMPT_ID, type HoldoutResult, type PromptRevision, type PromptRevisionState, type PromptVersion } from './types';

export type DecisionResult = { ok: boolean; error?: string };

/** Only to go back to. The ledger keeps the full history. */
const MAX_VERSIONS = 8;

const refuse = (error: string): DecisionResult => ({ ok: false, error });

/** The only way from a proposal into the prompt. With self-changes turned off it refuses and says why. */
export const approvePromptRevision = async (username: string = getActiveUsername()): Promise<DecisionResult> => {
    if (!username) return refuse('no active trader');
    const state = await loadState(username);
    const revision = state.proposal;
    if (revision?.status !== 'pending') return refuse('no pending proposal to approve');

    const { proposePromptChange } = await import('../SelfModificationService');
    const result = await proposePromptChange(revision.promptId, revision.after, revision.reason, { actor: 'agent' });
    if (!result.ok) return refuse(result.error);

    const { id, promptId, after: text, kind, baseline } = revision;
    const ledgerId = result.change.id;
    const approvedAt = new Date().toISOString();
    const holdout: HoldoutResult = { fills: 0, won: 0, lost: 0, expired: 0, hitRate: null };
    Object.assign(revision, { status: 'approved', ledgerId, approvedAt, holdout });
    const version: PromptVersion = {
        id, promptId, text, kind, approvedAt, ledgerId, baseline: { ...baseline }, holdout: { ...holdout }, deltaPp: null, status: 'measuring',
    };
    state.parentPool = [...(state.parentPool ?? []), version].slice(-MAX_VERSIONS);
    await saveState(username, state);
    devLog('[PromptRevision] approved:', ledgerId);
    return { ok: true };
};

/** `provenance` names the model that proposed it. Only the caller knows that; it is never guessed. */
export const dismissPromptRevision = async (
    username: string = getActiveUsername(), provenance?: ProvenanceInput,
): Promise<DecisionResult> => {
    if (!username) return refuse('no active trader');
    const state = await loadState(username);
    const revision = state.proposal;
    if (revision?.status !== 'pending') return refuse('no pending proposal to dismiss');
    try {
        // So that it isn't proposed again. By its text, because a new proposal gets a new id.
        const { recordRejectedFingerprint } = await import('../../learning/rejectedFingerprints');
        await recordRejectedFingerprint(
            { kind: `o150:${revision.kind}`, target: revision.promptId, content: revision.after },
            'proposal_reject', `O-150 ${revision.kind} revision dismissed`, username, provenance && { provenance },
        );
    } catch { /* The trader's "no" counts, even when it can't be remembered. */ }
    closeProposal(state, revision, 'dismissed');
    await saveState(username, state);
    return { ok: true };
};

/** Undoes an approved change in the prompt and ends its measurement. The caller saves the state. */
const undoRevision = async (
    state: PromptRevisionState, revision: PromptRevision & { ledgerId: string }, username: string, note: string,
): Promise<DecisionResult> => {
    const { revertSelfChange } = await import('../SelfModificationService');
    const result = await revertSelfChange(revision.ledgerId, 'owner', { username, note });
    if (!result.ok) return refuse(result.error);
    const version = updateVersion(state, revision);
    if (version && version.deltaPp === null) version.status = 'reverted';
    closeProposal(state, revision, revision.status === 'revert-recommended' ? 'revert-recommended' : 'approved');
    return { ok: true };
};

const isApplied = (revision?: PromptRevision): revision is PromptRevision & { ledgerId: string } => !!revision?.ledgerId;

/** Brings back the text from before the approved change. */
export const revertPromptRevision = async (username: string = getActiveUsername()): Promise<DecisionResult> => {
    if (!username) return refuse('no active trader');
    const state = await loadState(username);
    if (!isApplied(state.proposal)) return refuse('no approved revision to revert');
    const result = await undoRevision(state, state.proposal, username, 'reverted from the harness-optimization holdout');
    if (result.ok) await saveState(username, state);
    return result;
};

/** The ledger must not show two active changes of the same text. */
const undoOtherChanges = async (username: string, note: string): Promise<void> => {
    const { revertSelfChange } = await import('../SelfModificationService');
    for (const row of liveSelfChanges().filter(r => r.target === `prompt:${TARGET_PROMPT_ID}`)) {
        const result = await revertSelfChange(row.id, 'owner', { username, note });
        if (!result.ok) console.warn('[PromptRevision] could not undo', row.id, result.error);
    }
};

/** Not through `proposePromptChange`: that one makes a text that was just changed wait 6 hours. */
const putBack = async ({ id, text, kind, deltaPp }: PromptVersion, before: string, username: string): Promise<void> => {
    const now = new Date().toISOString();
    const delta = deltaPp === null ? 'ungraded' : `${deltaPp > 0 ? '+' : ''}${deltaPp}pp`;
    const row = SelfChangeSchema.parse({
        schemaVersion: 1,
        id: `config-rollback-${Date.now().toString(36)}`,
        tier: 'config',
        target: `prompt:${TARGET_PROMPT_ID}`,
        before,
        after: text,
        reason: `trader rollback to ranked parent ${id} (${kind}, holdout delta ${delta})`,
        status: 'active',
        actor: 'owner',
        version: 1,
        createdAt: now,
        updatedAt: now,
    });
    await savePromptOverride(TARGET_PROMPT_ID, text, username);
    await writeSelfChange(row, username);
};

/** Goes back to the best earlier version, or to the one named. */
export const rollbackToVersion = async (
    username: string = getActiveUsername(), versionId?: string,
): Promise<DecisionResult & { restoredId?: string }> => {
    if (!username) return refuse('no active trader');
    const state = await loadState(username);
    const versions = state.parentPool ?? [];
    const target = versionId ? versions.find(v => v.id === versionId) : rankVersions(versions)[0];
    if (!target) return refuse('no graded parent to roll back to — a parent earns its rank after the holdout grades it');
    if (target.deltaPp === null) return refuse('that parent is still measuring — no measured delta to rank it by yet');

    const builtIn = PROMPT_REGISTRY.find(p => p.id === TARGET_PROMPT_ID)?.fallback ?? '';
    const current = getPrompt(TARGET_PROMPT_ID, builtIn);
    if (current === target.text) return refuse('that parent is already the live harness text');

    const note = `reverted for parent-pool rollback to ${target.id}`;
    if (isApplied(state.proposal)) {
        const result = await undoRevision(state, state.proposal, username, note);
        if (!result.ok) return result;
    }
    await undoOtherChanges(username, note);
    if (target.text !== builtIn) await putBack(target, current, username);
    await saveState(username, state);
    devLog('[PromptRevision] went back to:', target.id);
    return { ok: true, restoredId: target.id };
};
