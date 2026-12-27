/** The Chat surface's system prompt. */

import { CHAT_SURFACE_SYSTEM_PROMPT } from '../../../constants/prompts/chatPrompts';
import { buildChatSurfaceSystemPrompt, formatRiskConstitutionBlock } from '../../../constants/prompts/tradingKernel';
import type { EffectivePromptProfile } from '../../../types/provider';
import { RISK_MANAGEMENT_RULES } from '../../../constants/prompts/analysisPrompts';
import { getPrompt } from '../../infrastructure/PromptOverrideService';
import { buildSkillsIndexForPrompt, usableSkillRows } from '../tradeChatContext';
import { promptSkillRows } from '../../learning/skills/skillStatus';
import { getMemoryFiles } from '../../learning/notebook/notebookState';
import { buildNotebookTopicsIndex } from '../../learning/memoryTopics';
import { buildLearningRulesIndex } from '../../../utils/learningRulesIndex';
import { dedupeInjectionBlocks } from '../../../utils/memoryInjectionDedup';
import { storageService } from '../../infrastructure/StorageService';
import { indexBudgetFor } from '../../../utils/promptIndexBudget';
import { getHarnessSettings, RISK_CONSTITUTION_MAX_CHARS } from '../../../utils/harnessSettings';
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../../../utils/contextWindow';
import { activeStrategiesBlock } from '../../learning/strategies/strategiesBlock';
import { buildProfileMemoryIndex } from '../../learning/facts/factIndex';
import { buildGlobalMemoryIndexSync } from '../../learning/sharedMemory/readMemories';
import { buildCuratedMemoryPromptBlock, getCachedCuratedMemorySnapshot } from '../../learning/curatedMemory/promptSnapshot';
import { buildGoalsIndex, goalMatchesMessage, listGoals } from '../../goals/GoalService';
import { PAPER_TRADING_PROMPT } from '../../analysis/deskTools/toolPrompts';

/** A turn's system prompt and the skills it lists. Returned together, so a record of which skills a
 *  turn saw cannot disagree with what was sent. */
export interface ChatSurfacePrompt {
    text: string;
    skills: string[];
}

/** The unchanging part of the prompt, kept per session so the provider can cache it. */
const chatSurfaceStaticCache = new Map<string, { staticText: string; skills: string[] }>();

export const clearChatSurfacePromptCache = (sessionKey?: string): void => {
    if (sessionKey) {
        for (const key of chatSurfaceStaticCache.keys()) {
            if (key.startsWith(`${sessionKey}::`)) chatSurfaceStaticCache.delete(key);
        }
        return;
    }
    chatSurfaceStaticCache.clear();
};

/** Build a system prompt: the mandate, then what the app knows about the trader.
 *
 *  With a `sessionKey` the unchanging part is frozen for the session. Anything that varies by message
 *  goes last, so it does not break the provider's cache. */
export const surfacePromptWith = (mandate: string, where: string, opts: { sessionKey?: string; memoryEnabled?: boolean; strategiesEnabled?: boolean; windowTokens?: number; matchText?: string; dynamicTailBlocks?: string[]; record?: { runId?: string; coin?: string } } = {}): ChatSurfacePrompt => {
    const memoryEnabled = opts.memoryEnabled !== false;
    // The trader's own risk rules, the same text and length limit as in the dock.
    let constitutionBlock = '';
    let constitutionRaw = '';
    try {
        constitutionRaw = (getHarnessSettings().riskConstitution ?? '').slice(0, RISK_CONSTITUTION_MAX_CHARS);
        constitutionBlock = formatRiskConstitutionBlock(constitutionRaw);
    } catch { /* absent settings = no block */ }
    const windowTokens = opts.windowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    let goalTriggerHint = '';
    if (opts.matchText) {
        try {
            const hit = listGoals()
                .filter(g => !g.focused && g.status === 'active' && goalMatchesMessage(g, opts.matchText as string))
                .slice(0, 2);
            if (hit.length > 0) {
                goalTriggerHint = `A goal's trigger matches this message: ${hit.map(g => `"${g.title}" (${g.slug})`).join(', ')} — read it with open_goal, and make it the environment only if the trader asks.`;
            }
        } catch {
            /* an unreadable goal store costs the hint, never the answer */
        }
    }
    const dynamicTail = (opts.dynamicTailBlocks ?? []).map(b => b.trim()).filter(Boolean);
    const cacheKey = opts.sessionKey
        ? `${opts.sessionKey}::${memoryEnabled ? 1 : 0}::${opts.strategiesEnabled !== false ? 1 : 0}::${windowTokens}::${mandate.length}::${where}::${constitutionRaw}`
        : null;
    const cachedStatic = cacheKey ? chatSurfaceStaticCache.get(cacheKey) : undefined;
    if (cachedStatic) {
        return {
            text: [cachedStatic.staticText, goalTriggerHint, ...dynamicTail].filter(Boolean).join('\n\n'),
            skills: cachedStatic.skills,
        };
    }
    const budget = indexBudgetFor(windowTokens);
    let riskMathBlock: string;
    try {
        riskMathBlock = getPrompt('analysis.risk_rules', RISK_MANAGEMENT_RULES).trim();
    } catch {
        riskMathBlock = RISK_MANAGEMENT_RULES.trim();
    }
    let skillsBlock: string;
    let skills: string[];
    try {
        const rows = promptSkillRows();
        skills = usableSkillRows(rows).slice(0, budget.skills).map(r => r.slug);
        skillsBlock = buildSkillsIndexForPrompt(rows, budget.skills, where);
    } catch {
        skills = [];
        skillsBlock = '';
    }
    let topicsBlock: string;
    try {
        const store = getMemoryFiles();
        topicsBlock = memoryEnabled ? buildNotebookTopicsIndex(store.files, store.folders, budget.topics) : '';
    } catch {
        topicsBlock = '';
    }
    let strategiesBlock: string;
    try {
        strategiesBlock = activeStrategiesBlock(3, { enabled: opts.strategiesEnabled });
    } catch {
        strategiesBlock = '';
    }
    let rulesBlock: string;
    try {
        if (memoryEnabled) {
            rulesBlock = buildLearningRulesIndex(storageService.loadLearningRules().rules, Math.min(6, budget.skills));
        } else {
            rulesBlock = '';
        }
    } catch {
        rulesBlock = '';
    }
    let memoryBlock: string;
    try {
        memoryBlock = memoryEnabled
            ? [buildProfileMemoryIndex(undefined, budget.memory), buildGlobalMemoryIndexSync()].filter(Boolean).join('\n\n')
            : '';
    } catch {
        memoryBlock = '';
    }
    const curatedMemoryBlock = memoryEnabled
        ? buildCuratedMemoryPromptBlock(getCachedCuratedMemorySnapshot())
        : '';
    let goalsBlock: string;
    try {
        goalsBlock = buildGoalsIndex(budget.goals);
    } catch {
        goalsBlock = '';
    }
    const [skillsRulesSkills, skillsRulesRules] = skillsBlock && rulesBlock
        ? dedupeInjectionBlocks([skillsBlock, rulesBlock]).blocks
        : [skillsBlock, rulesBlock];
    const staticText = [mandate, riskMathBlock, goalsBlock, constitutionBlock, skillsRulesSkills, skillsRulesRules, topicsBlock, strategiesBlock, memoryBlock, curatedMemoryBlock, PAPER_TRADING_PROMPT].filter(Boolean).join('\n\n');
    if (cacheKey) {
        chatSurfaceStaticCache.set(cacheKey, { staticText, skills });
    }
    return {
        // Unchanging text first and per-message text last. A contract check pins the opening order.
        text: [mandate, riskMathBlock, goalsBlock, constitutionBlock, skillsRulesSkills, skillsRulesRules, topicsBlock, strategiesBlock, memoryBlock, curatedMemoryBlock, PAPER_TRADING_PROMPT, goalTriggerHint, ...dynamicTail].filter(Boolean).join('\n\n'),
        skills,
    };
};

/** The Chat surface's prompt. It has no chart, so skills are matched to what the trader asks about. */
export const chatSurfaceSystemPrompt = (opts: { sessionKey?: string; memoryEnabled?: boolean; strategiesEnabled?: boolean; windowTokens?: number; matchText?: string; dynamicTailBlocks?: string[]; promptProfile?: EffectivePromptProfile; record?: { runId?: string; coin?: string } } = {}): ChatSurfacePrompt =>
    surfacePromptWith(
        opts.promptProfile ? buildChatSurfaceSystemPrompt(opts.promptProfile) : CHAT_SURFACE_SYSTEM_PROMPT,
        'what the trader asks about',
        opts,
    );
