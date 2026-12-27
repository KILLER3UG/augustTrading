import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolResult } from '../types';
import { rejectedResult } from '../toolResults';
import { seatAllows } from '../seatGrant';
import { asString, goalArrayArg, goalToolPolicyArg } from '../internal';
import type { GoalPatch, GoalRef, GoalTrigger } from '../../../../schemas/goal';
import { listSelfChanges } from '../../../selfMod/SelfChangeLedger';

/**
 * goalHandlers — the goal and self-change tools: list_goals, open_goal, create_goal, update_goal, restore_goal, list_self_changes, propose_self_change, revert_self_change.
 *
 * Moved out of `executor` › `executeDeskTool`'s switch verbatim. `runGoalTool` runs
 * its own switch over the same cases: a case that returned a finished
 * `DeskToolResult` still does; a case that set `content` and broke out now
 * returns it as a `DeskToolBody`, and the executor applies the budget, the
 * freshness stamps and the cache to it exactly as before.
 */
export async function runGoalTool(call: DeskToolCall, context: DeskToolContext, _fallback: string): Promise<DeskToolResult | DeskToolBody> {
    let content: string;

    switch (call.name) {
            case 'list_goals': {
                try {
                    const { listGoals } = await import('../../../goals/GoalService');
                    const goals = listGoals();
                    content = goals.length === 0
                        ? 'No goals yet. create_goal makes one; a goal is a durable work environment, not a chat title.'
                        : goals.map(g => `- ${g.slug} [${g.status}]${g.focused ? ' · FOCUSED' : ''} — ${g.title}: ${g.objective}${g.next ? ` · next: ${g.next}` : ''}`).join('\n');
                } catch (err) {
                    return rejectedResult(call, `list_goals rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'open_goal': {
                try {
                    const { getGoal } = await import('../../../goals/GoalService');
                    const slug = asString(call.arguments.slug).trim();
                    if (!slug) return rejectedResult(call, 'open_goal rejected: slug is required');
                    const goal = getGoal(slug);
                    if (!goal) return rejectedResult(call, `open_goal rejected: no goal "${slug}". list_goals names every goal.`);
                    content = JSON.stringify({ ...goal, history: goal.history.slice(-5) }, null, 2);
                } catch (err) {
                    return rejectedResult(call, `open_goal rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'create_goal': {
                try {
                    const { createGoal } = await import('../../../goals/GoalService');
                    const title = asString(call.arguments.title).trim();
                    const objective = asString(call.arguments.objective).trim();
                    if (!title || !objective) return rejectedResult(call, 'create_goal rejected: title and objective are required');
                    const inputs = goalArrayArg(call.arguments.inputs);
                    const outputs = goalArrayArg(call.arguments.outputs);
                    const triggers = goalArrayArg(call.arguments.triggers);
                    if (inputs === null || outputs === null || triggers === null) {
                        return rejectedResult(call, 'create_goal rejected: inputs, outputs and triggers must be JSON arrays');
                    }
                    const allowed = goalToolPolicyArg(call.arguments.allowed_tools, context.allowedTools);
                    if (!allowed.ok) return rejectedResult(call, `create_goal rejected: ${allowed.error}`);
                    const { filterMemoryWrite } = await import('../../../../utils/memoryWriteFilters');
                    const verdict = filterMemoryWrite([
                        title, objective, asString(call.arguments.next),
                        JSON.stringify(inputs ?? []), JSON.stringify(outputs ?? []), JSON.stringify(triggers ?? []),
                    ].join('\n'));
                    if (verdict.refused) return rejectedResult(call, `create_goal rejected: ${verdict.refused}`);
                    const goal = await createGoal({
                        title,
                        objective,
                        status: (asString(call.arguments.status) || 'active') as 'active' | 'paused' | 'done',
                        ...(asString(call.arguments.next) ? { next: asString(call.arguments.next) } : {}),
                        inputs: (inputs ?? []) as GoalRef[],
                        outputs: (outputs ?? []) as GoalRef[],
                        triggers: (triggers ?? []) as GoalTrigger[],
                        policy: allowed.tools ? { allowedTools: allowed.tools } : {},
                        focused: call.arguments.focused === true,
                        ...(asString(call.arguments.bot_id) ? { botId: asString(call.arguments.bot_id) } : {}),
                        ...(asString(call.arguments.strategy) ? { strategy: asString(call.arguments.strategy) } : {}),
                    }, { source: 'model', by: 'model', summary: 'created' });
                    content = JSON.stringify({
                        saved: true, slug: goal.slug, version: goal.version, focused: goal.focused,
                        note: 'Goal environment created in the notebook goals folder. Its previous state is versioned; restore_goal can undo later edits.',
                        ...(goal.focused ? { focus: 'applies from the NEXT turn' } : {}),
                    });
                } catch (err) {
                    return rejectedResult(call, `create_goal rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'update_goal': {
                try {
                    const { updateGoal } = await import('../../../goals/GoalService');
                    const slug = asString(call.arguments.slug).trim();
                    if (!slug) return rejectedResult(call, 'update_goal rejected: slug is required');
                    const patch: Record<string, unknown> = {};
                    for (const key of ['title', 'objective', 'status', 'next'] as const) {
                        if (call.arguments[key] !== undefined) patch[key] = asString(call.arguments[key]);
                    }
                    for (const key of ['inputs', 'outputs', 'triggers'] as const) {
                        const parsed = goalArrayArg(call.arguments[key]);
                        if (parsed === null) return rejectedResult(call, `update_goal rejected: ${key} must be a JSON array`);
                        if (parsed !== undefined) patch[key] = parsed;
                    }
                    const allowed = goalToolPolicyArg(call.arguments.allowed_tools, context.allowedTools);
                    if (!allowed.ok) return rejectedResult(call, `update_goal rejected: ${allowed.error}`);
                    if (allowed.tools !== undefined) patch.policy = { allowedTools: allowed.tools };
                    if (call.arguments.focused !== undefined) patch.focused = call.arguments.focused === true;
                    if (Object.keys(patch).length === 0) return rejectedResult(call, 'update_goal rejected: nothing to update');
                    {
                        const { filterMemoryWrite } = await import('../../../../utils/memoryWriteFilters');
                        const verdict = filterMemoryWrite(JSON.stringify(patch));
                        if (verdict.refused) return rejectedResult(call, `update_goal rejected: ${verdict.refused}`);
                    }
                    const ifVersion = typeof call.arguments.if_version === 'number' ? call.arguments.if_version : undefined;
                    const result = await updateGoal(slug, patch as GoalPatch, {
                        ifVersion, by: 'model', summary: Object.keys(patch).join(', '),
                    });
                    if ('conflict' in result) {
                        content = JSON.stringify({
                            saved: false, conflict: true, slug,
                            if_version: result.current.version,
                            current_objective: result.current.objective,
                            current_next: result.current.next,
                            current_status: result.current.status,
                            current_focused: result.current.focused,
                            note: 'Version conflict — merge your change into the current goal and call update_goal again with if_version set to the number above.',
                        });
                        break;
                    }
                    content = JSON.stringify({
                        saved: true, slug, version: result.goal.version, focused: result.goal.focused,
                        note: 'Goal updated; the previous snapshot is in history. restore_goal undoes it. A focus/policy change applies from the NEXT turn.',
                    });
                } catch (err) {
                    return rejectedResult(call, `update_goal rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'restore_goal': {
                try {
                    const { restoreGoal } = await import('../../../goals/GoalService');
                    const slug = asString(call.arguments.slug).trim();
                    const version = typeof call.arguments.version === 'number' ? call.arguments.version : NaN;
                    if (!slug || !Number.isFinite(version)) return rejectedResult(call, 'restore_goal rejected: slug and a numeric version are required');
                    const result = await restoreGoal(slug, version, { by: 'model' });
                    if ('conflict' in result) return rejectedResult(call, 'restore_goal rejected: the goal changed while restoring; open_goal and retry');
                    content = JSON.stringify({ restored: true, slug, version: result.goal.version, note: 'Restored as a new revision; the prior state is still in history.' });
                } catch (err) {
                    return rejectedResult(call, `restore_goal rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'list_self_changes': {
                try {
                    const { getSelfModMode } = await import('../../../selfMod/SelfModificationService');
                    const rows = listSelfChanges();
                    const shown = rows.slice(0, 8);
                    const line = (r: typeof shown[number]): string => {
                        const window = r.status === 'shadow'
                            ? ' · in shadow, being measured'
                            : r.status === 'active' && r.expiresAt
                                ? ` · reverts ${r.expiresAt.slice(0, 16)}Z` : '';
                        const was = r.before ? `was ${r.before.slice(0, 50)}; ` : '';
                        const ev = r.evidence ? ` · ${r.evidence.slice(0, 80)}` : '';
                        return `- ${r.id} [${r.status} · ${r.actor}] ${r.target.slice(0, 40)}: now ${r.after.slice(0, 50)} (${was}asked: ${r.reason.slice(0, 80)})${window}${ev}`;
                    };
                    content = [
                        `Self-modification is "${getSelfModMode()}". ${rows.length} ledger row(s)`
                        + `${rows.length > shown.length ? `, the ${shown.length} newest:` : ':'}`,
                        ...shown.map(line),
                        rows.length === 0
                            ? 'Nothing has been changed about the harness yet.'
                            : 'revert_self_change restores the exact value a row recorded. A config row reverts itself when its window closes; a shadow row is settled by the trades that ran under it.',
                    ].join('\n');
                } catch (err) {
                    return rejectedResult(call, `list_self_changes rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'propose_self_change': {
                try {
                    const svc = await import('../../../selfMod/SelfModificationService');
                    const kind = asString(call.arguments.kind).trim();
                    const target = asString(call.arguments.target).trim();
                    const reason = asString(call.arguments.reason).trim();
                    if (!target || !reason) return rejectedResult(call, 'propose_self_change rejected: target and reason are both required');
                    // kind:"setting" (or either setting name as the target)
                    // routes to the AI-setting card, NOT the self-mod ledger.
                    // It records a proposal only: no setting is written and no
                    // change is stamped into the ledger by this call.
                    if (kind === 'setting' || target === 'hybridIntelligence' || target === 'deskToolsEnabled') {
                        const { proposeAiSettingChange, currentHybridIntelligenceEnabled } = await import('../../../trade/aiSettingProposal');
                        const settingRaw = call.arguments.value;
                        let settingValue: boolean | undefined;
                        if (typeof settingRaw === 'boolean') settingValue = settingRaw;
                        else if (typeof settingRaw === 'string') {
                            const s = settingRaw.trim().toLowerCase();
                            if (s === 'true' || s === 'on' || s === '1') settingValue = true;
                            else if (s === 'false' || s === 'off' || s === '0') settingValue = false;
                            else {
                                try {
                                    const parsed: unknown = JSON.parse(settingRaw);
                                    if (typeof parsed === 'boolean') settingValue = parsed;
                                } catch { /* not a boolean literal */ }
                            }
                        }
                        const checked = proposeAiSettingChange({
                            target,
                            value: settingValue,
                            reason,
                            currentValue: target === 'hybridIntelligence' ? (context.hybridIntelligenceEnabled ?? await currentHybridIntelligenceEnabled()) : undefined,
                        });
                        if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
                        const p = checked.proposal;
                        content = [
                            `AI SETTING PROPOSED: ${p.target} ${p.currentValue ? 'ON' : 'OFF'} -> ${p.proposedValue ? 'ON' : 'OFF'} (${p.direction}).`,
                            'The trader sees a confirmation card; NOTHING changes until they confirm it. No setting was written and no self-modification was recorded by this call.',
                        ].join(' ');
                        break;
                    }
                    // A knob value may arrive as a JSON scalar or a string; the
                    // service decodes JSON either way, so normalize here rather
                    // than refuse a call that meant well.
                    const raw = call.arguments.value;
                    const value = typeof raw === 'string' ? raw : JSON.stringify(raw);
                    // A detached/restricted seat that was not given the write
                    // tool is read-only for its own harness, exactly as an
                    // unattended run is read-only for memory.
                    const readOnly = !seatAllows(context.allowedTools, 'propose_self_change');
                    const opts = { actor: 'agent' as const, readOnly };
                    const res = kind === 'knob'
                        ? await svc.proposeKnobChange(target, value, reason, opts)
                        : kind === 'prompt'
                            ? await svc.proposePromptChange(target, value, reason, opts)
                            : null;
                    if (!res) return rejectedResult(call, 'propose_self_change rejected: kind must be "knob" or "prompt"');
                    if (!res.ok) return rejectedResult(call, `propose_self_change rejected: ${res.error}`);
                    content = JSON.stringify({
                        changed: true,
                        id: res.change.id,
                        target: res.change.target,
                        status: res.change.status,
                        ...(res.change.expiresAt ? { revertsAt: res.change.expiresAt } : {}),
                        note: res.note ?? 'The previous value is in the ledger; revert_self_change restores it.',
                    });
                } catch (err) {
                    return rejectedResult(call, `propose_self_change rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'revert_self_change': {
                try {
                    const svc = await import('../../../selfMod/SelfModificationService');
                    const id = asString(call.arguments.id).trim();
                    if (!id) return rejectedResult(call, 'revert_self_change rejected: id is required');
                    const readOnly = !seatAllows(context.allowedTools, 'revert_self_change');
                    if (readOnly) return rejectedResult(call, 'revert_self_change rejected: this seat is read-only for the harness');
                    const res = await svc.revertSelfChange(id, 'agent');
                    if (!res.ok) return rejectedResult(call, `revert_self_change rejected: ${res.error}`);
                    content = JSON.stringify({
                        reverted: true, id: res.change.id, target: res.change.target,
                        note: 'The exact previous value is restored; the row keeps its audit history.',
                    });
                } catch (err) {
                    return rejectedResult(call, `revert_self_change rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
        default:
            throw new Error(`runGoalTool: ${call.name} is not one of its tools`);
    }
    return { content, pagingTail: '' };
}
