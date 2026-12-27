import { dataUnavailable } from '../../../../utils/harnessMarks';
import { toolLabel } from '../../../../utils/toolKinds';
import { formatChatHitsDigest, searchChatHistory } from '../../../infrastructure/sessionSearch';
import { recordUsage } from '../../../learning/featureUsage';
import { handleRecallTool } from '../../../learning/recall/recallTool';
import { formatUnifiedSessionSearchDigest, searchAllSessionsForTool } from '../../../trade/sessionSearchTool';
import { normalizePlanSteps, setTurnPlan } from '../../../trade/turnPlan';
import { requestUserInput } from '../../askUserInput';
import { readToolArtifact } from '../../toolArtifactStore';
import { TOOL_BUDGETS } from '../toolBudgets';
import { rejectedResult } from '../toolResults';
import { asString } from '../internal';
import { READ_PAGE_CHARS } from '../toolCache';
import type { DeskToolBody, DeskToolCall, DeskToolHandlers, DeskToolResult } from '../types';

/** Searches the stored analysis chats. `session_search` also covers the chat beside the chart. */
async function searchPastChats(call: DeskToolCall): Promise<DeskToolResult | DeskToolBody> {
    const query = asString(call.arguments.query);
    if (!query) {
        return { content: JSON.stringify({ error: 'query is required' }) };
    }
    const limitRaw = Number(call.arguments.limit);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(30, limitRaw)) : undefined;
    const sinceMs = Date.parse(asString(call.arguments.since));
    const untilMs = Date.parse(asString(call.arguments.until));
    const hits = await searchChatHistory(query, undefined, limit, {
        ...(Number.isFinite(sinceMs) ? { sinceMs } : {}),
        ...(Number.isFinite(untilMs) ? { untilMs } : {}),
    });
    return { content: formatChatHitsDigest(hits) };
}

/** Questions to the trader, the turn's own plan and stored results, and search over past chats. */
export const conversationTools: DeskToolHandlers = {
    async ask_user_input(call, context) {
        // Waits for the trader, with its own time limit (`askUserInput.ts`). `executeDeskTools` gives this tool no
        // deadline.
        const rawQuestions = Array.isArray(call.arguments.questions) ? call.arguments.questions : [];
        const questions = rawQuestions.slice(0, 3).map((q, i) => {
            const item = q as Record<string, unknown>;
            const opts = Array.isArray(item.options) ? item.options : [];
            return {
                id: asString(item.id) || `q${i + 1}`,
                question: asString(item.question) || '',
                allowText: item.allowText === true || opts.length === 0,
                options: opts.slice(0, 4).map((o, j) => {
                    const opt = o as Record<string, unknown>;
                    return {
                        id: asString(opt.id) || `o${j + 1}`,
                        label: asString(opt.label) || `Option ${j + 1}`,
                    };
                }),
            };
        }).filter(q => q.question.trim().length > 0);
        if (questions.length === 0) {
            return rejectedResult(call, 'ask_user_input rejected: it needs 1-3 questions with text.');
        }
        const outcome = await requestUserInput(questions, { asker: 'the desk', signal: context.signal });
        if (outcome.kind === 'answered') {
            const lines = questions.map(q => `${q.question} → ${outcome.answers[q.id] ?? '(no answer given)'}`);
            return {
                toolCallId: call.id,
                name: call.name,
                ok: true,
                content: `The trader answered:\n${lines.join('\n')}`,
            };
        }
        const why = outcome.kind === 'timeout'
            ? 'the trader did not answer within the window'
            : outcome.kind === 'superseded'
                ? 'a newer question replaced this one before it was answered'
                : outcome.reason;
        return {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            content: dataUnavailable(
                toolLabel(call.name),
                why,
                'Do not invent an answer. Continue only on assumptions you state out loud, or say the plan waits on the trader.',
            ),
        };
    },

    async update_plan(call, context) {
        // The chat draws the plan from the store in `turnPlan`, not from this reply, so a shortened reply does no harm.
        const verdict = normalizePlanSteps(call.arguments);
        if (!verdict.ok) {
            return rejectedResult(call, `update_plan rejected: ${verdict.error}`);
        }
        const plan = setTurnPlan(context.sessionId ?? '', verdict.steps);
        const completed = plan.steps.filter(s => s.status === 'completed').length;
        const content = JSON.stringify({
            ok: true,
            steps: plan.steps,
            in_progress: `${completed}/${plan.steps.length}`,
            note: 'Ephemeral for this turn only — nothing was persisted.',
        });
        return { content };
    },

    async suggest_next(call, context) {
        // The chat turns this reply into the buttons under the answer.
        const { parseNextStepsArgs, nextStepsContent } = await import('../../../trade/nextStepsCore');
        const parsed = parseNextStepsArgs(call.arguments as Record<string, unknown>, context.defaultSymbol ?? undefined);
        if (!parsed.ok) return rejectedResult(call, `suggest_next rejected: ${parsed.error}`);
        return { content: nextStepsContent(parsed.steps) };
    },

    async read_tool_output(call, context) {
        const args = call.arguments ?? {};
        const offset = Number(args.offset);
        // Never ask for more than the size budget lets through. The page would be cut, and still say that nothing is
        // left.
        const limit = Math.min(
            Number.isFinite(Number(args.limit)) ? Number(args.limit) : READ_PAGE_CHARS,
            READ_PAGE_CHARS,
        );
        const page = readToolArtifact(
            String(args.id ?? ''),
            Number.isFinite(offset) ? offset : 0,
            limit,
            Date.now(),
            context.artifactOwner,
        );
        // A missing result comes back as "data unavailable" text, not as a failed call.
        if (!page.ok) return { content: page.content };
        const pagingTail = '\n' + (page.nextOffset === null
            ? `[end of stored result ${page.artifact.id} — ${page.artifact.totalChars} chars, nothing further to read]`
            : `[next offset ${page.nextOffset} of ${page.artifact.totalChars} — call read_tool_output with offset=${page.nextOffset} for the rest]`);
        return { content: page.content, pagingTail };
    },

    async recall(call, context) {
        const content = handleRecallTool(
            { topic: asString(call.arguments.topic) },
            context.trades,
        );
        return { content };
    },

    recall_chat: searchPastChats,

    memory_search_sessions: searchPastChats,

    async session_search(call) {
        // Searches every kind of chat, and labels each hit with where it was said.
        const result = await searchAllSessionsForTool({
            query: asString(call.arguments.query),
            ...(typeof call.arguments.limit === 'number' ? { limit: call.arguments.limit } : {}),
            ...(typeof call.arguments.symbol === 'string' && asString(call.arguments.symbol) ? { symbol: asString(call.arguments.symbol) } : {}),
            ...(typeof call.arguments.session_id === 'string' && asString(call.arguments.session_id) ? { session_id: asString(call.arguments.session_id) } : {}),
            ...(typeof call.arguments.window === 'number' ? { window: call.arguments.window } : {}),
        });
        const content = formatUnifiedSessionSearchDigest(result, TOOL_BUDGETS.session_search ?? 3000);
        // Counts how often a synonym found the hit, to decide whether the synonym list is worth keeping.
        try {
            recordUsage('search.query');
            if (result.hits.some(h => h.viaSynonym)) recordUsage('search.synonym_hit');
        } catch { /* a lost count never breaks the search */ }
        return { content };
    },
};
