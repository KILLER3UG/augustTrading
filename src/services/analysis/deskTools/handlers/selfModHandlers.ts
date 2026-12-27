import type { SelfChange } from '../../../../schemas/selfChange';
import { listSelfChanges } from '../../../selfMod/SelfChangeLedger';
import { asString } from '../internal';
import { seatAllows } from '../seatGrant';
import { rejectedResult } from '../toolResults';
import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolHandlers, DeskToolResult } from '../types';
import { rejectOnThrow } from './rejectOnThrow';

/** Changes a model may make to August's own settings and prompts. Every change is recorded and can be reverted. */

const SHOWN_CHANGES = 8;

const importSelfMod = () => import('../../../selfMod/SelfModificationService');

const describeChange = (c: SelfChange): string => {
    const until = c.status === 'shadow'
        ? ' · in shadow, being measured'
        : c.status === 'active' && c.expiresAt ? ` · reverts ${c.expiresAt.slice(0, 16)}Z` : '';
    const was = c.before ? `was ${c.before.slice(0, 50)}; ` : '';
    const evidence = c.evidence ? ` · ${c.evidence.slice(0, 80)}` : '';
    return `- ${c.id} [${c.status} · ${c.actor}] ${c.target.slice(0, 40)}: now ${c.after.slice(0, 50)} (${was}asked: ${c.reason.slice(0, 80)})${until}${evidence}`;
};

/** Reads true and false in the ways that models write them. */
const switchValueOf = (raw: unknown): boolean | undefined => {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw !== 'string') return undefined;
    const word = raw.trim().toLowerCase();
    if (word === 'true' || word === 'on' || word === '1') return true;
    if (word === 'false' || word === 'off' || word === '0') return false;
    return undefined;
};

/** The two AI switches are the trader's, so this puts a card in the chat and changes nothing. */
async function proposeSwitch(
    call: DeskToolCall, context: DeskToolContext, target: string, reason: string,
): Promise<DeskToolResult | DeskToolBody> {
    const { proposeAiSettingChange, currentHybridIntelligenceEnabled } = await import('../../../trade/aiSettingProposal');
    const checked = proposeAiSettingChange({
        target,
        value: switchValueOf(call.arguments.value),
        reason,
        currentValue: target === 'hybridIntelligence'
            ? (context.hybridIntelligenceEnabled ?? await currentHybridIntelligenceEnabled())
            : undefined,
    });
    if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
    const p = checked.proposal;
    return {
        content: [
            `AI SETTING PROPOSED: ${p.target} ${p.currentValue ? 'ON' : 'OFF'} -> ${p.proposedValue ? 'ON' : 'OFF'} (${p.direction}).`,
            'The trader sees a confirmation card; NOTHING changes until they confirm it. No setting was written and no self-modification was recorded by this call.',
        ].join(' '),
    };
}

export const selfModTools: DeskToolHandlers = {
    list_self_changes: rejectOnThrow(async () => {
        const { getSelfModMode } = await importSelfMod();
        const rows = listSelfChanges();
        const shown = rows.slice(0, SHOWN_CHANGES);
        return {
            content: [
                `Self-modification is "${getSelfModMode()}". ${rows.length} ledger row(s)${rows.length > shown.length ? `, the ${shown.length} newest:` : ':'}`,
                ...shown.map(describeChange),
                rows.length === 0
                    ? 'Nothing has been changed about the harness yet.'
                    : 'revert_self_change restores the exact value a row recorded. A config row reverts itself when its window closes; a shadow row is settled by the trades that ran under it.',
            ].join('\n'),
        };
    }),

    propose_self_change: rejectOnThrow(async (call, context) => {
        const selfMod = await importSelfMod();
        const kind = asString(call.arguments.kind).trim();
        const target = asString(call.arguments.target).trim();
        const reason = asString(call.arguments.reason).trim();
        if (!target || !reason) return rejectedResult(call, 'propose_self_change rejected: target and reason are both required');
        if (kind === 'setting' || target === 'hybridIntelligence' || target === 'deskToolsEnabled') {
            return proposeSwitch(call, context, target, reason);
        }
        if (kind !== 'knob' && kind !== 'prompt') return rejectedResult(call, 'propose_self_change rejected: kind must be "knob" or "prompt"');

        const raw = call.arguments.value;
        const value = typeof raw === 'string' ? raw : JSON.stringify(raw);
        const options = { actor: 'agent' as const, readOnly: !seatAllows(context.allowedTools, 'propose_self_change') };
        const propose = kind === 'knob' ? selfMod.proposeKnobChange : selfMod.proposePromptChange;
        const result = await propose(target, value, reason, options);
        if (!result.ok) return rejectedResult(call, `propose_self_change rejected: ${result.error}`);
        const { change } = result;
        return {
            content: JSON.stringify({
                changed: true,
                id: change.id,
                target: change.target,
                status: change.status,
                ...(change.expiresAt ? { revertsAt: change.expiresAt } : {}),
                note: result.note ?? 'The previous value is in the ledger; revert_self_change restores it.',
            }),
        };
    }),

    revert_self_change: rejectOnThrow(async (call, context) => {
        const { revertSelfChange } = await importSelfMod();
        const id = asString(call.arguments.id).trim();
        if (!id) return rejectedResult(call, 'revert_self_change rejected: id is required');
        if (!seatAllows(context.allowedTools, 'revert_self_change')) {
            return rejectedResult(call, 'revert_self_change rejected: this seat is read-only for the harness');
        }
        const result = await revertSelfChange(id, 'agent');
        if (!result.ok) return rejectedResult(call, `revert_self_change rejected: ${result.error}`);
        return {
            content: JSON.stringify({
                reverted: true, id: result.change.id, target: result.change.target,
                note: 'The exact previous value is restored; the row keeps its audit history.',
            }),
        };
    }),
};
