import type { GoalPatch, GoalRef, GoalTrigger } from '../../../../schemas/goal';
import { asString, goalArrayArg, goalToolPolicyArg } from '../internal';
import { rejectedResult } from '../toolResults';
import type { DeskToolHandlers } from '../types';
import { rejectOnThrow } from './rejectOnThrow';

/** Goals: long-running pieces of work with their own instructions, and a history that can be restored. */

const importGoals = () => import('../../../goals/GoalService');

/** Why the text may not be stored, for example because it holds a password, or undefined when it may. */
const refusedText = async (text: string): Promise<string | undefined> => {
    const { filterMemoryWrite } = await import('../../../../utils/memoryWriteFilters');
    return filterMemoryWrite(text).refused || undefined;
};

export const goalTools: DeskToolHandlers = {
    list_goals: rejectOnThrow(async () => {
        const { listGoals } = await importGoals();
        const goals = listGoals();
        return {
            content: goals.length === 0
                ? 'No goals yet. create_goal makes one; a goal is a durable work environment, not a chat title.'
                : goals.map(g => `- ${g.slug} [${g.status}]${g.focused ? ' · FOCUSED' : ''} — ${g.title}: ${g.objective}${g.next ? ` · next: ${g.next}` : ''}`).join('\n'),
        };
    }),

    open_goal: rejectOnThrow(async call => {
        const { getGoal } = await importGoals();
        const slug = asString(call.arguments.slug).trim();
        if (!slug) return rejectedResult(call, 'open_goal rejected: slug is required');
        const goal = getGoal(slug);
        if (!goal) return rejectedResult(call, `open_goal rejected: no goal "${slug}". list_goals names every goal.`);
        return { content: JSON.stringify({ ...goal, history: goal.history.slice(-5) }, null, 2) };
    }),

    create_goal: rejectOnThrow(async (call, context) => {
        const { createGoal } = await importGoals();
        const args = call.arguments;
        const title = asString(args.title).trim();
        const objective = asString(args.objective).trim();
        if (!title || !objective) return rejectedResult(call, 'create_goal rejected: title and objective are required');
        const inputs = goalArrayArg(args.inputs);
        const outputs = goalArrayArg(args.outputs);
        const triggers = goalArrayArg(args.triggers);
        if (inputs === null || outputs === null || triggers === null) {
            return rejectedResult(call, 'create_goal rejected: inputs, outputs and triggers must be JSON arrays');
        }
        const allowed = goalToolPolicyArg(args.allowed_tools, context.allowedTools);
        if (!allowed.ok) return rejectedResult(call, `create_goal rejected: ${allowed.error}`);

        const next = asString(args.next);
        const refused = await refusedText([
            title, objective, next, JSON.stringify(inputs ?? []), JSON.stringify(outputs ?? []), JSON.stringify(triggers ?? []),
        ].join('\n'));
        if (refused) return rejectedResult(call, `create_goal rejected: ${refused}`);

        const botId = asString(args.bot_id);
        const strategy = asString(args.strategy);
        const goal = await createGoal({
            title,
            objective,
            status: (asString(args.status) || 'active') as 'active' | 'paused' | 'done',
            ...(next ? { next } : {}),
            inputs: (inputs ?? []) as GoalRef[],
            outputs: (outputs ?? []) as GoalRef[],
            triggers: (triggers ?? []) as GoalTrigger[],
            policy: allowed.tools ? { allowedTools: allowed.tools } : {},
            focused: args.focused === true,
            ...(botId ? { botId } : {}),
            ...(strategy ? { strategy } : {}),
        }, { source: 'model', by: 'model', summary: 'created' });
        return {
            content: JSON.stringify({
                saved: true, slug: goal.slug, version: goal.version, focused: goal.focused,
                note: 'Goal environment created in the notebook goals folder. Its previous state is versioned; restore_goal can undo later edits.',
                ...(goal.focused ? { focus: 'applies from the NEXT turn' } : {}),
            }),
        };
    }),

    update_goal: rejectOnThrow(async (call, context) => {
        const { updateGoal } = await importGoals();
        const args = call.arguments;
        const slug = asString(args.slug).trim();
        if (!slug) return rejectedResult(call, 'update_goal rejected: slug is required');
        const patch: Record<string, unknown> = {};
        for (const key of ['title', 'objective', 'status', 'next'] as const) {
            if (args[key] !== undefined) patch[key] = asString(args[key]);
        }
        for (const key of ['inputs', 'outputs', 'triggers'] as const) {
            const list = goalArrayArg(args[key]);
            if (list === null) return rejectedResult(call, `update_goal rejected: ${key} must be a JSON array`);
            if (list !== undefined) patch[key] = list;
        }
        const allowed = goalToolPolicyArg(args.allowed_tools, context.allowedTools);
        if (!allowed.ok) return rejectedResult(call, `update_goal rejected: ${allowed.error}`);
        if (allowed.tools !== undefined) patch.policy = { allowedTools: allowed.tools };
        if (args.focused !== undefined) patch.focused = args.focused === true;
        if (Object.keys(patch).length === 0) return rejectedResult(call, 'update_goal rejected: nothing to update');
        const refused = await refusedText(JSON.stringify(patch));
        if (refused) return rejectedResult(call, `update_goal rejected: ${refused}`);

        const result = await updateGoal(slug, patch as GoalPatch, {
            ifVersion: typeof args.if_version === 'number' ? args.if_version : undefined,
            by: 'model',
            summary: Object.keys(patch).join(', '),
        });
        if ('conflict' in result) {
            const { current } = result;
            return {
                content: JSON.stringify({
                    saved: false, conflict: true, slug,
                    if_version: current.version,
                    current_objective: current.objective,
                    current_next: current.next,
                    current_status: current.status,
                    current_focused: current.focused,
                    note: 'Version conflict — merge your change into the current goal and call update_goal again with if_version set to the number above.',
                }),
            };
        }
        return {
            content: JSON.stringify({
                saved: true, slug, version: result.goal.version, focused: result.goal.focused,
                note: 'Goal updated; the previous snapshot is in history. restore_goal undoes it. A focus/policy change applies from the NEXT turn.',
            }),
        };
    }),

    restore_goal: rejectOnThrow(async call => {
        const { restoreGoal } = await importGoals();
        const slug = asString(call.arguments.slug).trim();
        const version = typeof call.arguments.version === 'number' ? call.arguments.version : NaN;
        if (!slug || !Number.isFinite(version)) return rejectedResult(call, 'restore_goal rejected: slug and a numeric version are required');
        const result = await restoreGoal(slug, version, { by: 'model' });
        if ('conflict' in result) return rejectedResult(call, 'restore_goal rejected: the goal changed while restoring; open_goal and retry');
        return {
            content: JSON.stringify({ restored: true, slug, version: result.goal.version, note: 'Restored as a new revision; the prior state is still in history.' }),
        };
    }),
};
