/**
 * Learns lasting facts about the trader from recent chats: favourite coins, risk habits, repeated mistakes, how they like
 * their answers. Every second chat, one model call reads the conversation. What it finds is saved like any other memory,
 * marked as automatic, and can be deleted in Settings.
 *
 * Lessons about the market do not belong here. Those become skills and notes.
 */
import type { ProviderConfig } from '../../types/provider';
import { sendChatRequest, type ChatMessage } from '../providers/GenericProviderService';
import { TASK_BUDGETS } from '../providers/taskBudgets';
import { effortForTask } from '../providers/reasoningControls';
import { extractAndParseJson } from '../../utils/jsonUtils';
import { isRecord } from '../../utils/isRecord';
import { z } from 'zod';
import { getActiveUsername } from '../../utils/activeUser';
import { normalizeKind, slugify, type ProfileMemoryKind } from './facts/fact';
import { buildProfileMemoryIndex } from './facts/factIndex';
import { listProfileMemories } from './facts/readFacts';
import { rememberWithConsolidation } from './facts/consolidateFacts';
import { memoryEntryLabel } from './memoryTopics';
import { getUserProfile } from '../infrastructure/dbService';
import { checkProfileBiasPromotionEligibility } from './tradeRules/promotionChecks';
import { getHarnessSettings } from '../../utils/harnessSettings';

const COUNTER_KEY = 'trader_learner_counter_v1';
const TOGGLE_KEY = 'trader_learning_v1';
const EVERY_SESSIONS = 2;
const MIN_TRANSCRIPT_CHARS = 200;

export const isTraderLearningEnabled = (username = getActiveUsername()): boolean => {
    try { return localStorage.getItem(`${TOGGLE_KEY}:${username}`) !== '0'; } catch { return true; }
};

export const setTraderLearningEnabled = (on: boolean, username = getActiveUsername()): void => {
    try { localStorage.setItem(`${TOGGLE_KEY}:${username}`, on ? '1' : '0'); } catch { /* noop */ }
};

/** Counts one chat, and says whether it is time to learn. */
const recordSessionForLearning = (username: string): boolean => {
    try {
        const key = `${COUNTER_KEY}:${username}`;
        const n = Number(localStorage.getItem(key) || '0') + 1;
        if (n >= EVERY_SESSIONS) {
            localStorage.setItem(key, '0');
            return true;
        }
        localStorage.setItem(key, String(n));
        return false;
    } catch {
        return false;
    }
};

const LearnedFactSchema = z.object({
    name: z.string().min(3).max(60),
    description: z.string().min(10).max(160),
    kind: z.string(),
    body: z.string().min(10).max(1_000),
    /** The group it is shown in. The model may make a new one. */
    section: z.string().min(2).max(40).optional(),
    /** For a rule such as "when X, avoid Y": what could be known before the trade. */
    knowableAtEntry: z.array(z.string()).max(6).optional(),
});

type LearnedFact = z.infer<typeof LearnedFactSchema>;

const learnerPrompt = (transcript: string, existingIndex: string): string => [
    'From this trading-app conversation, extract DURABLE facts about the TRADER — the kind of thing that should shape every future collaboration.',
    'Look for: preferred symbols/timeframes/session times; risk habits (sizing, stop discipline, leverage comfort); recurring mistakes THEY make; strategy preferences; how they like answers delivered (concise vs deep, numbers-first, warnings wanted…).',
    'Rules:',
    '- Only durable facts: explicitly stated, or clearly repeated. One-off price talk is NOT a fact.',
    '- For a BEHAVIORAL RULE about the trader ("when X, do/skip/avoid Y"), also return `knowableAtEntry`: the observations that were knowable BEFORE the entry (regime, session, plan state) — never anything read off the post-entry price path. A rule whose support is hindsight will be refused.',
    '- Facts about the TRADER, never market lessons (those live in the skill system) and never any keys/codes.',
    '- Update-not-duplicate: skip a fact whose slug+description already exists below unless it genuinely changed.',
    '- Every fact carries a `section`: reuse one from the SECTIONS line in ALREADY KNOWN when it fits, or create a concise trading category (e.g. Trading, Risk, Instruments, Psychology, Process, Session). Reuse the same spelling for the same kind of fact.',
    '- 0 to 3 facts per pass. Fewer, better.',
    'Return ONLY a JSON array of {"name":"short kebab-name","description":"one line ≤140 chars","kind":"user|feedback|project|reference","section":"Trading|Risk|Instruments|Psychology|Process|Session|<a new concise category>","body":"the fact (markdown)"} — [] when nothing durable surfaced.',
    '',
    existingIndex ? `ALREADY KNOWN:\n${existingIndex}` : 'ALREADY KNOWN: (nothing yet)',
    '',
    'RECENT CONVERSATIONS:',
    transcript.slice(-12_000),
].join('\n');

/** Both the switch for this and the one for memory as a whole must be on. */
const mayLearn = async (username: string): Promise<boolean> => {
    if (!isTraderLearningEnabled(username)) return false;
    try {
        return (await getUserProfile(username))?.settings?.isGlobalMemoryEnabled !== false;
    } catch {
        return true;
    }
};

/**
 * A rule about how the trader behaves needs evidence from enough chats, and must be checkable before a trade. One about
 * risk is never saved from here, because only the trader sets those.
 */
const ruleIsSupported = (text: string, knowableAtEntry: string[], sessions: number): boolean => {
    if (!/\b(?:when|whenever|always|never|avoid|until|instead of|cap|risk|stop|size|leverage)\b/i.test(text)) return true;
    const affectsRiskRules = /\b(?:risk|stop|size|sizing|leverage|guardrail)\b/i.test(text);
    const ids = Array.from({ length: sessions }, (_, i) => `session-${i}`);
    return checkProfileBiasPromotionEligibility({
        evidenceIds: ids,
        sessionIds: ids,
        biasStatement: text,
        knowableAtEntry,
        ...(affectsRiskRules ? { affectsRiskRules: true, traderConfirmed: false } : {}),
    }).ok;
};

/** Checks one fact and saves it. True when it was saved. */
const saveFact = async (fact: LearnedFact, known: ReadonlySet<string>, sessions: number, username: string): Promise<boolean> => {
    const slug = slugify(fact.name);
    if (!slug || known.has(`${slug}|${fact.description.toLowerCase()}`)) return false;
    const kind: ProfileMemoryKind = normalizeKind(fact.kind) ?? 'user';
    const text = `${fact.description}\n${fact.body}`;
    const { filterMemoryWrite } = await import('../../utils/memoryWriteFilters');
    const verdict = filterMemoryWrite(text);
    if (verdict.refused) return false;
    if (verdict.sensitive && getHarnessSettings().sensitiveMemoryEnabled !== true) return false;
    if (!ruleIsSupported(text, fact.knowableAtEntry ?? [], sessions)) return false;
    const saved = await rememberWithConsolidation({
        slug,
        name: fact.name,
        title: memoryEntryLabel(fact.name),
        description: fact.description,
        kind,
        body: fact.body,
        source: 'auto',
        tag: 'observed',
        ...(fact.section ? { section: fact.section } : {}),
        ...(verdict.sensitive ? { sensitive: true } : {}),
    }, { username });
    return saved.ok && !('conflict' in saved.result) && saved.result.persisted !== false;
};

/** Returns how many facts were saved. Never throws. */
export const runTraderLearner = async (
    username: string,
    config: ProviderConfig,
    transcripts: string[],
): Promise<number> => {
    if (!(await mayLearn(username))) return 0;
    const flat = transcripts.join('\n\n').trim();
    if (flat.length < MIN_TRANSCRIPT_CHARS || !recordSessionForLearning(username)) return 0;
    const existing = buildProfileMemoryIndex(username);
    try {
        const raw = await sendChatRequest(
            config,
            [{ role: 'user', content: learnerPrompt(flat, existing) } as ChatMessage],
            { maxTokens: TASK_BUDGETS.chat, temperature: 0.2, reasoningEffort: effortForTask('postMortem') },
        );
        const parsed = extractAndParseJson(raw);
        const arr = Array.isArray(parsed) ? parsed : isRecord(parsed) ? (parsed.facts ?? []) : [];
        if (!Array.isArray(arr)) return 0;
        const known = new Set(listProfileMemories(username).map(e => `${e.slug}|${e.description.toLowerCase()}`));
        let written = 0;
        for (const item of arr.slice(0, 3)) {
            const fact = LearnedFactSchema.safeParse(item);
            if (fact.success && await saveFact(fact.data, known, transcripts.length, username)) written += 1;
        }
        return written;
    } catch (e) {
        console.warn('[TraderLearner] pass failed:', e);
        return 0;
    }
};
