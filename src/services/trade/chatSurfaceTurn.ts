/**
 * One answer on the Chat surface, with the desk's tools.
 *
 * It runs the same tool loop as the chart dock (`toolTurn`). What differs is the row: the dock writes a
 * `chatStore` entry, and this writes a `Message`, which the Journal and the learning loop also read.
 *
 * Bots do not come through here. A bot's chat uses `streamQuickResponse`, with its own persona and
 * memory. The parts of a turn are in `chatSurface/`.
 */

import type { LoggedTrade } from '../../types';
import type { Message } from '../../types/message';
import type { ProviderConfig } from '../../types/provider';
import type { ChatMessage } from '../providers/GenericProviderService';
import { MessageRole } from '../../types';
import { CASUAL_CHAT_SYSTEM_PROMPT } from '../../constants/prompts/chatPrompts';
import { resolveEffectivePromptProfile } from '../../constants/prompts/tradingKernel';
import { TASK_BUDGETS } from '../providers/taskBudgets';
import { resolveComposerEffort, type ReasoningEffort } from '../providers/reasoningControls';
import { resolveContextWindow } from '../../utils/contextWindow';
import { listProfileMemories } from '../learning/facts/readFacts';
import { getCachedCuratedMemorySnapshot } from '../learning/curatedMemory/promptSnapshot';
import { selectFailureEpisodes } from '../learning/turnRecall/recallFailures';
import { selectPreTurnMemories } from '../learning/turnRecall/recallMemories';
import { listDeclines } from './declineLog';
import { readSignals } from '../signals/signalLedger';
import { classifyUtcSession } from '../../utils/utcSession';
import { autopsyRowsFromSignals } from '../learning/executionAutopsy/autopsyRows';
import { focusedGoal } from '../goals/GoalService';
import { runToolTurn, type CaptureSnapshot, type ToolTurnEvents, type ToolTurnOutcome, type ToolTurnRequest } from './toolTurn';
import * as chatStore from './chatStore';
import { isMarketReadTool } from '../analysis/deskToolShared';
import { PLAN_MODE_MANDATE } from '../../utils/toolKinds';
import { collectLiveMarketContextForSymbol } from './scopedRulesRuntime';
import { evaluateScopedRules, formatLiveTapeHeader } from './scopedRules';
import { listSkillFiles, getSkill } from '../learning/skills/skillFiles';
import { cachedSkillStatusRows, touchSkillUsage } from '../learning/skills/skillStatus';
import { routeSkillsForContext } from '../learning/skills/skillRouting';
import { skillFormatIssues } from '../../utils/skillFrontmatter';
import { parseSlashSkillInvocation } from '../../utils/composerRefs';
import { userContentWithImage } from './userContentWithImage';
import { saveToolPayload } from './toolPayloadStore';
import { appendToolActions } from '../../utils/toolActions';
import { recordToolTurnUsage } from '../../utils/sessionUsage';
import { truncationNotice, withTruncationWindow } from '../../utils/finishReason';
import { plausibilityNotice } from './replyPlausibility';
import { liveMarkForSymbol, sameSymbol } from './symbolMark';
import { maybeRunAgentLearningPass, maybeRunMemoryDreamIfDue } from '../learning/learningPassWiring';
import { prepareStableSystemPrompt, surfacePrefixKey } from './systemPrefixCore';
import { applyGroundingMandate, groundingNotice } from './chatSurface/grounding';
import { runSurfacePanelTool } from './chatSurface/surfacePanelTools';
import { chatSurfaceSystemPrompt } from './chatSurface/surfacePrompt';
import { CHAT_SURFACE_TOOLS } from './chatSurface/surfaceTools';

/** Whose lines these are in a row's live tool feed. */
const DESK_SPEAKER = 'desk';

/** The most lines kept in the live tool feed. */
export const MAX_LIVE_TOOL_LINES = 8;

/** The most characters of retrieved context sent with a turn, about 3,000 tokens.
 *
 *  The caller puts the lessons that matter most first, so the cut falls on the general notes at the
 *  end. Too low a limit cuts into the trader's own trade lessons. */
const EXTRA_CONTEXT_CHAR_CAP = 12_000;

/** The messages for one turn: system, history, then the trader's line with its screenshot.
 *
 *  `history` usually ends with that line already, so it is replaced, not sent twice. Older screenshots
 *  are not sent again: this surface sends its whole history, and the images would cost too much. */
export const chatSurfaceTurnMessages = (
    history: readonly Message[],
    prompt: string,
    image: string | undefined,
    selectedModel: string,
    systemPrompt?: string,
    /** A summary of turns too old to send, as a second system message after the instructions. */
    threadSummary?: string,
): ChatMessage[] => {
    const messages: ChatMessage[] = (history || []).map(m => ({
        role: m.role === MessageRole.AI ? 'assistant' : m.role === MessageRole.SYSTEM ? 'system' : 'user',
        content: m.text,
    }));
    messages.unshift({ role: 'system', content: systemPrompt || CASUAL_CHAT_SYSTEM_PROMPT });
    const digest = (threadSummary ?? '').trim();
    if (digest) {
        messages.splice(1, 0, {
            role: 'system',
            content: `EARLIER IN THIS SESSION (summarized as the context window filled; the most recent turns follow verbatim):\n${digest}`,
        });
    }
    const attachment = image ? { kind: 'image' as const, payload: image } : undefined;
    const last = messages[messages.length - 1];
    if (last?.content !== prompt) {
        messages.push({ role: 'user', content: userContentWithImage(prompt, attachment, selectedModel) });
    } else {
        last.content = userContentWithImage(prompt, attachment, selectedModel);
    }
    return messages;
};

export interface ChatSurfaceTurnRequest {
    config: ProviderConfig;
    history: readonly Message[];
    prompt: string;
    /** A chart screenshot attached to this message, as a data URL. */
    image?: string;
    /** Replaces the standard prompt, for a caller with its own mandate. */
    systemPrompt?: string;
    /** The composer's thinking effort. Unset means the task's default. */
    effort?: ReasoningEffort;
    /** The Settings memory switch, default true. False removes memory from the prompt; the memory tools
     *  stay. */
    memoryEnabled?: boolean;
    /** The Settings strategies switch, default true. False removes strategies from the prompt. */
    strategiesEnabled?: boolean;
    /** Retrieved lessons and notes for this turn, most important first. */
    extraContext?: string;
    /** How the caller chose that context. Saved on any signal this turn records. */
    memoryRecipe?: import('../../types/signal').SignalMemoryRecipe;
    symbol?: string | null;
    interval?: string;
    /** A summary of the turns too old to send, written in the background. */
    threadSummary?: string;
    trades: LoggedTrade[];
    signal: AbortSignal;
    /** When the row was painted; its duration counts from here. */
    startedAt: number;
    /** Change this turn's row. The caller fixes which one, so a run that outlives its screen still
     *  writes to the right place. */
    patch: (fn: (m: Message) => Message) => void;
    /** Show the text and reasoning so far. The caller limits how often it paints. */
    paint: (text: string, thinking: string) => void;
    /** The answer must rest on market data read this turn. */
    requireTools?: boolean;
    /** The trader pressed Full analysis. Separate from `requireTools`, which a message that asks about
     *  the live market also sets. */
    fullAnalysis?: boolean;
    /** The conversation id. */
    sessionId?: string;
    /** Plan Mode for this turn. Defaults to the open chat's setting. */
    planMode?: boolean;
}

/** Run the turn. Errors go to the caller, which knows whether to show a toast, a note or both. */
export const runChatSurfaceTurn = async (req: ChatSurfaceTurnRequest): Promise<ToolTurnOutcome> => {
    let reasoning = '';
    let visible = '';
    // Counted as they happen, for the learning pass.
    const toolNames: string[] = [];
    const toolLines: string[] = [];
    const events: ToolTurnEvents = {
        setText: text => { visible = text; req.paint(text, reasoning); },
        addReasoning: chunk => { reasoning += chunk; req.paint(visible, reasoning); },
        addToolCall: name => { toolNames.push(name); },
        // Two fields: `toolEvents` keeps every line for the finished work card, and `liveToolEvents` keeps
        // the last few while the answer is still streaming.
        addToolLine: line => {
            toolLines.push(line);
            return req.patch(m => {
                const feed = m.liveToolEvents?.[DESK_SPEAKER] ?? '';
                const lines = feed ? `${feed}\n${line}`.split('\n') : [line];
                return {
                    ...m,
                    toolEvents: [...(m.toolEvents ?? []), line],
                    liveToolEvents: { ...m.liveToolEvents, [DESK_SPEAKER]: lines.slice(-MAX_LIVE_TOOL_LINES).join('\n') },
                };
            });
        },
        addLiveToolLine: line => req.patch(m => {
            const feed = m.liveToolEvents?.[DESK_SPEAKER] ?? '';
            const lines = feed ? `${feed}\n${line}`.split('\n') : [line];
            return { ...m, liveToolEvents: { ...m.liveToolEvents, [DESK_SPEAKER]: lines.slice(-MAX_LIVE_TOOL_LINES).join('\n') } };
        }),
        attachPayload: payload => {
            try {
                saveToolPayload(payload);
            } catch {
                // The line is already on the row. A failed save must not break it.
            }
            // The id lets the row open the full result. It belongs to the last line, which the tool loop
            // added just before this.
            req.patch(m => {
                const ids = [...(m.toolIds ?? [])];
                const lines = m.toolEvents ?? [];
                // Pad, or every later id moves to the wrong row.
                while (ids.length < lines.length) ids.push('');
                ids[Math.max(0, lines.length - 1)] = payload.toolCallId;
                return { ...m, toolIds: ids };
            });
        },
        addAction: action => req.patch(m => appendToolActions([m], m.id, [{ ...action, speaker: action.speaker || DESK_SPEAKER }])[0]),
    };

    const planMode = req.planMode ?? (chatStore.getPlanMode(req.sessionId) || chatStore.getPlanMode());
    const planCapture: { planId: string | null; symbol: string | null; playbookId: string | null; snapshot: CaptureSnapshot | null } = { planId: null, symbol: null, playbookId: null, snapshot: null };
    const transport: ToolTurnRequest['transport'] = {
        defaultSymbol: req.symbol ?? null,
        // The same key the turn-plan pill reads.
        sessionId: req.sessionId ?? undefined,
        memoryRecipe: req.memoryRecipe,
        allowedTools: CHAT_SURFACE_TOOLS,
        goalAllowedTools: focusedGoal()?.policy.allowedTools,
        maxTokens: TASK_BUDGETS.chat,
        temperature: 0.4,
        reasoningEffort: resolveComposerEffort(req.effort, 'tradingDecision'),
        chartInterval: req.interval,
        trades: req.trades,
        planMode,
        executePanelTool: call => runSurfacePanelTool(call, { req, planMode, planCapture, liveMark: () => liveCtx }),
    };

    const allInstalledSkills = listSkillFiles();
    const skillStatuses = cachedSkillStatusRows();
    const slashSkillInv = typeof req.prompt === 'string'
        ? parseSlashSkillInvocation(
            req.prompt,
            allInstalledSkills
                .filter(sk => skillStatuses[sk.slug]?.status !== 'archived')
                .map(sk => sk.slug),
        )
        : null;
    const invokedSkill = slashSkillInv ? getSkill(slashSkillInv.slug) : null;
    if (invokedSkill) {
        void touchSkillUsage(invokedSkill.slug).catch(() => { /* best-effort */ });
    }
    const initialViewedSkills = invokedSkill
        ? [{ slug: invokedSkill.slug, body: invokedSkill.body, version: invokedSkill.version }]
        : undefined;
    const invokedSkillBlock = invokedSkill
        ? `[INVOKED PLAYBOOK — /${invokedSkill.slug} (${invokedSkill.name}, v${invokedSkill.version}) — loaded deterministically by slash trigger]\n${invokedSkill.body}`
        : '';
    const effectivePrompt = invokedSkill && typeof req.prompt === 'string'
        ? (slashSkillInv?.rest || `Apply /${invokedSkill.slug}${req.symbol ? ` to ${req.symbol}` : ''}.`)
        : req.prompt;

    const liveCtx = req.symbol ? collectLiveMarketContextForSymbol(req.symbol, { interval: req.interval }) : null;
    const liveTapeTail = liveCtx
        ? formatLiveTapeHeader({
            symbol: liveCtx.symbol,
            interval: req.interval ?? null,
            markPrice: liveCtx.markPrice,
            session: liveCtx.session,
            regime: liveCtx.regime,
            regimesByTf: liveCtx.regimesByTf,
            fundingRate: liveCtx.fundingRate,
            paperHeat: liveCtx.paperHeat,
            equityBasis: liveCtx.equityBasis,
        })
        : '';
    const scopedTail = liveCtx
        ? evaluateScopedRules({
            regime: liveCtx.regime,
            fundingRate: liveCtx.fundingRate,
            dailyDrawdownPct: liveCtx.dailyDrawdownPct,
            killSwitchActive: liveCtx.killSwitchActive,
            maxDailyDrawdownPct: liveCtx.maxDailyDrawdownPct,
        }).promptTailBlock
        : '';
    const skillRoutingTail = liveCtx
        ? routeSkillsForContext(
            allInstalledSkills
                .filter(sk => !invokedSkill || sk.slug !== invokedSkill.slug)
                .map(sk => ({
                    slug: sk.slug,
                    name: sk.name,
                    description: sk.description,
                    content: sk.file.content,
                    status: skillStatuses[sk.slug]?.status,
                    formatIssues: skillFormatIssues(sk.file.content).map(i => i.what),
                })),
            {
                symbol: liveCtx.symbol,
                session: liveCtx.session,
                nowMs: liveCtx.nowMs,
                regime: liveCtx.regime,
                fundingRate: liveCtx.fundingRate,
                dailyDrawdownPct: liveCtx.dailyDrawdownPct,
                killSwitchActive: liveCtx.killSwitchActive,
            },
        ).promptTailBlock
        : '';
    const memoryRecallTail = liveCtx && req.memoryEnabled !== false
        ? selectPreTurnMemories({
            symbol: liveCtx.symbol,
            session: liveCtx.session,
            regime: liveCtx.regime,
            memoryMd: getCachedCuratedMemorySnapshot().memoryMd,
            profileEntries: listProfileMemories(),
            maxItems: 3,
        }).promptTailBlock
        : '';
    const failureRecallTail = liveCtx && req.memoryEnabled !== false
        ? selectFailureEpisodes({
            symbol: liveCtx.symbol,
            session: liveCtx.session,
            regime: liveCtx.regime,
            declines: listDeclines(),
            immediateStopOuts: autopsyRowsFromSignals(readSignals()).map(r => ({
                id: r.id,
                symbol: r.symbol,
                direction: r.direction,
                outcomeR: r.outcomeR,
                mfeR: r.mfeR,
                regime: r.regime,
                session: classifyUtcSession(r.openedAtMs),
                closedAtMs: r.closedAtMs,
                playbook: r.playbook,
            })),
            maxItems: 2,
        }).promptTailBlock
        : '';
    // Facts first and the directive last, next to the question. The dock uses the same order.
    const dynamicTailBlocks = [
        liveTapeTail,
        scopedTail,
        skillRoutingTail,
        memoryRecallTail,
        failureRecallTail,
        invokedSkillBlock,
        planMode ? PLAN_MODE_MANDATE : '',
    ].filter(Boolean);
    const prompt = req.systemPrompt
        ? {
            text: [req.systemPrompt, ...dynamicTailBlocks].filter(Boolean).join('\n\n'),
            skills: [] as string[],
        }
        : chatSurfaceSystemPrompt({
            sessionKey: req.sessionId,
            memoryEnabled: req.memoryEnabled !== false,
            strategiesEnabled: req.strategiesEnabled !== false,
            windowTokens: req.config ? resolveContextWindow(req.config).tokens : undefined,
            promptProfile: resolveEffectivePromptProfile(req.config),
            // Goals are matched against the trader's own words only.
            matchText: typeof effectivePrompt === 'string' ? effectivePrompt : undefined,
            dynamicTailBlocks,
        });

    // In the system message, because a model reads a user message as the trader speaking.
    const extraContext = (req.extraContext ?? '').trim();
    const contextBlock = extraContext
        ? `\n\n## What you already know about this trader\n${extraContext.slice(0, EXTRA_CONTEXT_CHAR_CAP)}${
            extraContext.length > EXTRA_CONTEXT_CHAR_CAP ? '\n… (retrieved context truncated)' : ''
        }`
        : '';
    const rawSystemText = applyGroundingMandate(`${prompt.text}${contextBlock}`, req.requireTools === true);
    const surfaceSplitIdx = rawSystemText.indexOf('\n\n**SKILLS');
    const prefixKey = surfacePrefixKey(req.sessionId);
    const sentHistoryChars = (req.history ?? []).reduce((n, m) => n + m.text.length, 0)
        + (req.threadSummary ?? '').length;
    const stableSurface = surfaceSplitIdx > 0
        ? prepareStableSystemPrompt(prefixKey, rawSystemText.slice(0, surfaceSplitIdx), [
            { key: 'dynamic_context', content: rawSystemText.slice(surfaceSplitIdx + 2) },
        ], sentHistoryChars)
        : prepareStableSystemPrompt(prefixKey, rawSystemText, [], sentHistoryChars);
    const systemText = stableSurface.system;
    const baseSurfaceMessages = chatSurfaceTurnMessages(req.history, effectivePrompt, req.image, req.config.selectedModel, systemText, req.threadSummary);
    const surfaceMessages = stableSurface.delta
        ? [...baseSurfaceMessages.slice(0, -1), { role: 'user' as const, content: stableSurface.delta }, baseSurfaceMessages[baseSurfaceMessages.length - 1]]
        : baseSurfaceMessages;
    let sawMarketTool = false;
    const tracked: ToolTurnEvents = {
        ...events,
        // Only a market read counts. A plan, a memory or a skill edit proves nothing about the market.
        addToolCall: name => { if (isMarketReadTool(name)) sawMarketTool = true; },
    };
    // Counted for this run alone. A provider that stops at its token limit returns an ordinary success, so
    // this is the only sign that the answer was cut off.
    const { value: out, summary } = await withTruncationWindow(async (recordFinishReason) => await runToolTurn({
        config: req.config,
        messages: surfaceMessages,
        signal: req.signal,
        startedAt: req.startedAt,
        effort: resolveComposerEffort(req.effort, 'tradingDecision'),
        transport: {
            ...transport,
            ...(initialViewedSkills ? { initialViewedSkills } : {}),
            onFinishReason: recordFinishReason,
        },
        events: tracked,
        memoryEnabled: req.memoryEnabled !== false,
        lastUserMessage: typeof effectivePrompt === 'string' ? effectivePrompt : undefined,
        capturePlan: () => (planCapture.planId
            ? { planId: planCapture.planId, symbol: planCapture.symbol ?? '', playbookId: planCapture.playbookId, snapshot: planCapture.snapshot }
            : null),
    }));
    recordToolTurnUsage({
        startedAt: req.startedAt,
        workedMs: out.workedMs,
        modelId: req.config.selectedModel,
        usage: out.usage,
        usageCalls: out.usageCalls,
        answer: out.text,
        rates: {
            inputUsdPer1k: req.config.inputUsdPer1k,
            outputUsdPer1k: req.config.outputUsdPer1k,
        },
    });
    // An incomplete answer matters more than an unchecked one, so this notice comes first. A run that the
    // loop already repaired gets none.
    const cutOff = out.recoveredFromTruncation ? '' : truncationNotice(summary);
    let final: ToolTurnOutcome = out;
    if (cutOff) {
        final = {
            ...out,
            notice: out.notice ? `${cutOff} ${out.notice}` : cutOff,
        };
    } else {
        const grounding = groundingNotice({
            fullAnalysis: req.fullAnalysis === true,
            requireTools: req.requireTools === true,
            sawMarketTool,
            interrupted: out.interrupted,
            answer: out.text,
        });
        if (grounding) final = { ...out, notice: grounding };
        // Check the answer's prices against the coin they are about: a plan names its own symbol. No price for
        // that coin means no check.
        const judgedSymbol = planCapture.symbol || req.symbol || null;
        const judgedMark = judgedSymbol && liveCtx && sameSymbol(liveCtx.symbol, judgedSymbol)
            ? liveCtx.markPrice
            : liveMarkForSymbol(judgedSymbol);
        const implausible = plausibilityNotice({
            answer: out.text,
            mark: judgedMark ?? null,
            symbol: judgedSymbol,
            interrupted: out.interrupted,
        });
        if (implausible) final = { ...final, notice: final.notice ? `${final.notice} ${implausible}` : implausible };
    }
    // Learn from it in the background. A stopped or steered turn settled nothing to learn from, and a
    // memory-off chat teaches nothing.
    if (!final.interrupted && !final.steered && req.memoryEnabled !== false) {
        const skillsUsed = toolLines
            .map(line => /(?:skill_view|skill_reader|read_skill)\D*([a-z0-9][a-z0-9-]*)/i.exec(line)?.[1] ?? '')
            .filter(s => s.length > 0);
        if (skillsUsed.length > 0) {
            req.patch(m => ({ ...m, injectedSkills: skillsUsed }));
        }
        void maybeRunAgentLearningPass({
            sid: req.sessionId ?? 'chat-surface',
            userMessage: typeof req.prompt === 'string' ? req.prompt : '',
            assistantMessage: final.text,
            toolCallCount: toolNames.length || toolLines.length,
            skillsUsed,
        }).catch(() => { /* a learning pass never breaks a turn */ });
        void maybeRunMemoryDreamIfDue().catch(() => { /* best-effort */ });
    }
    return final;
};
