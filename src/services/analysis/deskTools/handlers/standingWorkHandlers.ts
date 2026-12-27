import { deskRuleLine, readDeskRules, retireDeskRule } from '../../../learning/deskReview/deskRules';
import { readDeskReview } from '../../../learning/deskReview/reviewRecord';
import { rejectedResult } from '../toolResults';
import { asString } from '../internal';
import type { DeskToolHandlers } from '../types';

/** Work that outlives the turn: triggers, background tasks, desk rules and the desk's own state. */
export const standingWorkTools: DeskToolHandlers = {
    async standing_trigger(call, context) {
        // The trader's "whenever X, do Y" rules (services/trade/triggerService).
        const ts = await import('../../../trade/triggerService');
        const action = asString(call.arguments.action) || 'list';
        if (action === 'create') {
            const { parseTriggerCondition, describeTrigger } = await import('../../../trade/triggerCore');
            const args = { ...call.arguments } as Record<string, unknown>;
            if (!args.symbol && context.defaultSymbol) args.symbol = context.defaultSymbol;
            const cond = parseTriggerCondition(args);
            if (!cond.ok) return rejectedResult(call, `standing_trigger rejected: ${cond.error}`);
            const created = ts.createTrigger({
                condition: cond.condition,
                instruction: asString(call.arguments.instruction),
                ...(context.sessionId ? { sid: context.sessionId } : {}),
                ...(typeof call.arguments.days === 'number' ? { days: call.arguments.days } : {}),
            });
            if (!created.ok) return rejectedResult(call, `standing_trigger rejected: ${created.error}`);
            return { content: JSON.stringify({ ok: true, armed: describeTrigger(created.trigger), note: cond.condition.kind === 'before_commit' ? 'Armed. It holds a signal until that tool has run; it shows no banner. Tell the trader in one line.' : 'Armed. A fire shows the trader a banner with a sound and wakes this thread with the instruction. Tell the trader in one line what is armed, and that August must stay running (the tray is enough).' }) };
        }
        if (action === 'remove') {
            const gone = ts.removeTrigger(asString(call.arguments.id));
            if (!gone) return rejectedResult(call, 'standing_trigger remove rejected: no trigger with that id — call standing_trigger list.');
            return { content: JSON.stringify({ ok: true, removed: gone.id }) };
        }
        return { content: ts.describeTriggersForModel() || 'No standing triggers are armed.' };
    },

    async background_task(call, context) {
        // Hand-off jobs checked by the background seat (services/trade/backgroundTasks).
        const bt = await import('../../../trade/backgroundTasks');
        const action = asString(call.arguments.action) || 'list';
        if (action === 'start') {
            const started = bt.startTask({
                title: asString(call.arguments.title),
                instruction: asString(call.arguments.instruction),
                symbol: asString(call.arguments.symbol) || context.defaultSymbol || '',
                ...(context.sessionId ? { sid: context.sessionId } : {}),
                ...(typeof call.arguments.every_min === 'number' ? { everyMin: call.arguments.every_min } : {}),
                ...(typeof call.arguments.hours === 'number' ? { hours: call.arguments.hours } : {}),
            });
            if (!started.ok) return rejectedResult(call, `background_task rejected: ${started.error}`);
            return { content: JSON.stringify({ ok: true, started: bt.describeTask(started.task), note: 'Running in the background; the result is posted back into this chat. Tell the trader in one line what you are watching and until when, and that August must stay running (the tray is enough).' }) };
        }
        if (action === 'cancel') {
            const out = bt.cancelTask(asString(call.arguments.id));
            if (!out) return rejectedResult(call, 'background_task cancel rejected: no running task with that id — call background_task list.');
            return { content: JSON.stringify({ ok: true, cancelled: out.id }) };
        }
        return { content: bt.describeTasksForModel() || 'No background tasks are running.' };
    },

    async desk_rules(call) {
        // The rules and reviews August wrote for itself (learning/deskReview). The model can read them, or
        // retire a rule when the trader says so. It can't adopt one: only the graded calls do that.
        const action = asString(call.arguments.action) || 'list';
        if (action === 'retire') {
            const id = asString(call.arguments.id);
            const reason = asString(call.arguments.reason);
            if (!id || !reason) return rejectedResult(call, 'desk_rules retire rejected: an id (from list) and the trader\'s reason are required.');
            const out = retireDeskRule(id, `trader: ${reason}`);
            if (!out) return rejectedResult(call, `desk_rules retire rejected: no live rule "${id}". Call desk_rules list for the ids.`);
            try {
                const { appendAutonomyRecord } = await import('../../../trade/autonomyLedger');
                appendAutonomyRecord({ subsystem: 'learning', summary: `Trader retired desk rule ${out.action.toUpperCase()} ${out.situation}: ${reason}`.slice(0, 300), undo: { kind: 'none' } });
            } catch { /* ledger is best-effort */ }
            return { content: JSON.stringify({ ok: true, retired: deskRuleLine(out) }) };
        }
        if (action !== 'list') return rejectedResult(call, 'desk_rules: action must be list or retire.');
        const rules = readDeskRules();
        const env = readDeskReview();
        const section = (status: string) => rules.filter(r => r.status === status).map(r => `- ${deskRuleLine(r)}${r.retiredReason ? ` — ${r.retiredReason}` : ''}`).join('\n') || '(none)';
        const content = [
            `ADOPTED (in force, context not veto):\n${section('adopted')}`,
            `SHADOW (being tested on the tape; adopt at 8+ forward cases when the bound clears):\n${section('shadow')}`,
            `RETIRED (recent):\n${rules.filter(r => r.status === 'retired').slice(0, 5).map(r => `- ${deskRuleLine(r)} — ${r.retiredReason ?? ''}`).join('\n') || '(none)'}`,
            `LESSONS:\n${env.lessons.slice(0, 10).map(l => `- ${l.situation}: ${l.lesson} (${l.worked}/${l.n})`).join('\n') || '(none yet)'}`,
            env.reviews[0] ? `LATEST REVIEW (${env.reviews[0].kind}, ${new Date(env.reviews[0].at).toISOString().slice(0, 10)}): ${env.reviews[0].note}` : 'No review has run yet — the first runs once 3+ cases are graded.',
        ].join('\n\n');
        return { content };
    },

    async desk_state(call, context) {
        const { deskState } = await import('../../../trade/deskState');
        return { content: JSON.stringify(await deskState({ section: asString(call.arguments.section), coin: asString(call.arguments.coin), limit: Number(call.arguments.limit) }, context.trades?.length)) };
    },
};
