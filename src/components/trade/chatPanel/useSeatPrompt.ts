/** The system prompt for the panel's chats, frozen per chat so the provider's prompt cache keeps working. */

import { useCallback, useRef, useSyncExternalStore } from 'react';
import type { LoggedTrade } from '../../../types';
import type { ProviderConfig } from '../../../types/provider';
import {
    buildTradeChatSystemPrompt,
    formatRiskConstitutionBlock,
    resolveEffectivePromptProfile,
} from '../../../constants/prompts/tradingKernel';
import { resolveAgentContext, SINGLE_AGENT_MEMORY_BUDGET, type ResolvedAgentContext } from '../../../services/agents/agentContext';
import type { AgentBot } from '../../../services/agents/agentRoster';
import { PAPER_TRADING_PROMPT } from '../../../services/analysis/deskTools/toolPrompts';
import { buildGoalsIndex } from '../../../services/goals/GoalService';
import { storageService } from '../../../services/infrastructure/StorageService';
import {
    buildCuratedMemoryPromptBlock,
    getCachedCuratedMemorySnapshot,
} from '../../../services/learning/curatedMemory/promptSnapshot';
import { getMemoryFiles } from '../../../services/learning/notebook/notebookState';
import { buildNotebookTopicsIndex } from '../../../services/learning/memoryTopics';
import { buildProfileMemoryIndex } from '../../../services/learning/facts/factIndex';
import { listProfileMemories } from '../../../services/learning/facts/readFacts';
import { skillIndexRows, usableSkillRows } from '../../../services/learning/skills/skillIndex';
import { contentVersion } from '../../../services/learning/skills/skillMarkdown';
import { promptSkillRows } from '../../../services/learning/skills/skillStatus';
import { activeStrategiesBlock } from '../../../services/learning/strategies/strategiesBlock';
import { buildSkillsIndexForPrompt } from '../../../services/trade/tradeChatContext';
import { DEFAULT_CONTEXT_WINDOW_TOKENS, resolveContextWindow } from '../../../utils/contextWindow';
import { getHarnessSettings, RISK_CONSTITUTION_MAX_CHARS, subscribeHarnessSettings } from '../../../utils/harnessSettings';
import { buildLearningRulesIndex } from '../../../utils/learningRulesIndex';
import { indexBudgetFor } from '../../../utils/promptIndexBudget';

/** Goals, skills, learned rules and notebook topics, one line each. The model opens the ones it needs. */
const skillsIndexForPrompt = (config: ProviderConfig | null, memoryEnabled: boolean): string => {
    try {
        // Sized to the model, so a small one gets short lists.
        const budget = indexBudgetFor(config ? resolveContextWindow(config).tokens : DEFAULT_CONTEXT_WINDOW_TOKENS);
        const store = getMemoryFiles();
        const topics = memoryEnabled ? buildNotebookTopicsIndex(store.files, store.folders, budget.topics) : '';
        const goals = buildGoalsIndex(budget.goals);
        const rules = memoryEnabled
            ? buildLearningRulesIndex(storageService.loadLearningRules().rules, Math.min(6, budget.skills))
            : '';
        return [goals, buildSkillsIndexForPrompt(promptSkillRows(), budget.skills), rules, topics].filter(Boolean).join('\n\n');
    } catch {
        return '';
    }
};

/** Active plans only. A draft is not guidance yet. */
const strategiesForPrompt = (enabled: boolean | undefined): string => {
    try {
        return activeStrategiesBlock(3, { enabled });
    } catch {
        return '';
    }
};

interface SeatPromptInputs {
    activeId: string;
    symbol: string;
    provider: ProviderConfig | null;
    trades: LoggedTrade[];
    memoryEnabled: boolean;
    strategiesEnabled: boolean | undefined;
}

export interface SeatPrompt {
    systemPromptFor: (bot?: AgentBot, roleNote?: string) => string;
    getIndexDeltaNote: () => string;
}

export const useSeatPrompt = ({
    activeId, symbol, provider, trades, memoryEnabled, strategiesEnabled,
}: SeatPromptInputs): SeatPrompt => {
    /** The saved prompts. What changes after that is told through `getIndexDeltaNote`. */
    const sessionSystemPromptCacheRef = useRef<Map<string, {
        prompt: string;
        skillSlugs: string[];
        /** Name to description, to tell what was added, edited or removed since. */
        skillIndexSnapshot: Record<string, string>;
        memorySig: string;
        memorySnapshot: Record<string, string>;
        strategiesSig: string;
    }>>(new Map());

    const activePromptCacheKeyRef = useRef<string>('');

    const harness = useSyncExternalStore(subscribeHarnessSettings, getHarnessSettings, getHarnessSettings);
    // The trader's own risk rules come first. Editing them in Settings starts a new prompt.
    const riskConstitution = (harness.riskConstitution ?? '').slice(0, RISK_CONSTITUTION_MAX_CHARS);
    const constitutionBlock = formatRiskConstitutionBlock(riskConstitution);
    const constitutionHash = riskConstitution ? contentVersion(riskConstitution) : '';

    /** The prompt for one seat. The same chat, seat, model and switches always get the same text. */
    const systemPromptFor = useCallback((bot?: AgentBot, roleNote?: string): string => {
        const promptProfile = resolveEffectivePromptProfile(provider);
        const cacheKey = [
            activeId,
            bot?.id ?? 'solo',
            bot ? symbol : '',
            provider?.id ?? '',
            provider?.selectedModel ?? '',
            promptProfile,
            memoryEnabled ? 'mem1' : 'mem0',
            strategiesEnabled !== false ? 'strat1' : 'strat0',
            constitutionHash,
            roleNote ?? '',
        ].join('|');
        activePromptCacheKeyRef.current = cacheKey;
        const cached = sessionSystemPromptCacheRef.current.get(cacheKey);
        if (cached) return cached.prompt;

        const skillsBlock = skillsIndexForPrompt(provider, memoryEnabled);
        const strategiesBlock = strategiesForPrompt(strategiesEnabled);
        const memoryBlock = memoryEnabled
            ? buildProfileMemoryIndex(undefined, indexBudgetFor(provider ? resolveContextWindow(provider).tokens : DEFAULT_CONTEXT_WINDOW_TOKENS).memory)
            : '';
        // Taken once. Later memory writes do not change it.
        const curatedMemoryBlock = memoryEnabled
            ? buildCuratedMemoryPromptBlock(getCachedCuratedMemorySnapshot())
            : '';
        let agent: ResolvedAgentContext | null = null;
        if (bot) {
            try {
                const knownCoins = [...new Set(
                    (trades ?? [])
                        .map(t => t?.analysis?.coinName)
                        .filter((a): a is string => typeof a === 'string' && a.length >= 2),
                )];
                agent = resolveAgentContext(bot, { coin: symbol, knownCoins }, SINGLE_AGENT_MEMORY_BUDGET);
            } catch {
                agent = null;
            }
        }
        const persona = [agent?.persona, roleNote].filter(Boolean).join('\n\n');
        const kernelPrompt = buildTradeChatSystemPrompt(promptProfile);
        const base = `${constitutionBlock ? `${constitutionBlock}

` : ''}${kernelPrompt}${skillsBlock ? `\n\n${skillsBlock}` : ''}${strategiesBlock ? `\n\n${strategiesBlock}` : ''}${memoryBlock ? `\n\n${memoryBlock}` : ''}${curatedMemoryBlock ? `\n\n${curatedMemoryBlock}` : ''}${agent?.notes ? `\n\n## Your private notes\n${agent.notes}` : ''}${PAPER_TRADING_PROMPT ? `\n\n${PAPER_TRADING_PROMPT}` : ''}`;
        const skillRows = usableSkillRows(skillIndexRows());
        const skillSlugs = skillsBlock ? skillRows.map(r => r.slug) : [];
        const skillIndexSnapshot = Object.fromEntries(skillRows.map(r => [r.slug, r.description]));
        const memorySnapshot: Record<string, string> = {};
        if (memoryEnabled) {
            try {
                for (const e of listProfileMemories(undefined).filter(e => !e.sensitive)) memorySnapshot[e.slug] = e.description;
            } catch { /* a snapshot miss just weakens the delta note */ }
        }
        const prompt = persona ? `${base}\n\n## Your role\n${persona}` : base;
        if (sessionSystemPromptCacheRef.current.size > 32) {
            const oldest = sessionSystemPromptCacheRef.current.keys().next();
            if (!oldest.done) sessionSystemPromptCacheRef.current.delete(oldest.value);
        }
        sessionSystemPromptCacheRef.current.set(cacheKey, {
            prompt,
            skillSlugs,
            skillIndexSnapshot,
            memorySig: memoryBlock,
            memorySnapshot,
            strategiesSig: strategiesBlock,
        });
        return prompt;
    }, [activeId, symbol, provider, trades, memoryEnabled, strategiesEnabled]);

    /** What changed since the prompt was saved. Sent with the next message. */
    const getIndexDeltaNote = useCallback((): string => {
        const key = activePromptCacheKeyRef.current;
        const cached = key ? sessionSystemPromptCacheRef.current.get(key) : undefined;
        if (!cached) return '';
        const notes: string[] = [];
        try {
            // Name them, or the model spends a call finding out what changed.
            const skillRows = usableSkillRows(skillIndexRows());
            const currentSkillMap: Record<string, string> = Object.fromEntries(skillRows.map(r => [r.slug, r.description]));
            const addedSkills = skillRows.map(r => r.slug).filter(sg => !(sg in cached.skillIndexSnapshot));
            const removedSkills = cached.skillSlugs.filter(sg => !(sg in currentSkillMap));
            const editedSkills = skillRows.filter(r => r.slug in cached.skillIndexSnapshot && cached.skillIndexSnapshot[r.slug] !== r.description).map(r => r.slug);
            if (addedSkills.length > 0) notes.push(`New skills since session start: ${addedSkills.slice(0, 8).join(', ')} (call skill_view to read).`);
            if (editedSkills.length > 0) notes.push(`Skills edited since session start: ${editedSkills.slice(0, 8).join(', ')} (re-read with skill_view; the frozen copy is stale).`);
            if (removedSkills.length > 0) notes.push(`Skills removed/merged since session start: ${removedSkills.slice(0, 8).join(', ')} (drop them from your working set).`);
            if (memoryEnabled) {
                const currentMemSlugs: Record<string, string> = {};
                try {
                    for (const e of listProfileMemories(undefined).filter(e => !e.sensitive)) currentMemSlugs[e.slug] = e.description;
                } catch { /* no store: no memory delta */ }
                const addedMem = Object.keys(currentMemSlugs).filter(sg => !(sg in cached.memorySnapshot));
                const removedMem = Object.keys(cached.memorySnapshot).filter(sg => !(sg in currentMemSlugs));
                const editedMem = Object.keys(currentMemSlugs).filter(sg => sg in cached.memorySnapshot && cached.memorySnapshot[sg] !== currentMemSlugs[sg]);
                if (addedMem.length > 0 || removedMem.length > 0 || editedMem.length > 0) {
                    const parts: string[] = [];
                    if (addedMem.length > 0) parts.push(`added: ${addedMem.slice(0, 6).join(', ')}`);
                    if (editedMem.length > 0) parts.push(`edited: ${editedMem.slice(0, 6).join(', ')}`);
                    if (removedMem.length > 0) parts.push(`removed: ${removedMem.slice(0, 6).join(', ')}`);
                    notes.push(`User memory index changed since session start — ${parts.join('; ')} (memory_read the ones that matter).`);
                }
            }
            const currentStrat = strategiesForPrompt(strategiesEnabled);
            if (currentStrat !== cached.strategiesSig) {
                notes.push('Active strategies changed since session start.');
            }
        } catch {
        // The message goes out without the note.
        }
        return notes.join(' ');
    }, [memoryEnabled, provider, strategiesEnabled]);

    return { systemPromptFor, getIndexDeltaNote };
};
