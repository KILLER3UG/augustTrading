/**
 * agentSettingsCatalog — every setting an agent with Agent access may read,
 * and how each one is changed.
 *
 * TWO KINDS (owner ruling, 2026-12-27):
 *   direct  the agent changes it: paper trading, analysis, journal, memory,
 *           prompts, AI models. Written through the SAME writer Settings uses.
 *   card    a limit REAL trades are sized or refused by. The agent proposes;
 *           the trader's confirm on the risk card is what writes it
 *           (`services/trade/riskChangeProposal`).
 * A setting that is in neither is the trader's alone, and `TRADER_ONLY` says
 * so: a new control in Settings gets a row here or a line there.
 */
import { getActiveUsername } from '../../utils/activeUser';
import { getHarnessSettings, saveHarnessSettings, type HarnessSettings } from '../../utils/harnessSettings';
import { getAutoJournalRules, setAutoJournalRule, type AutoJournalPolicy } from '../../utils/autoJournalRules';
import { loadChecklistConfig, saveChecklistConfig } from '../../utils/checklist';
import { getSelectedMarketVenue, MARKET_VENUE_OPTIONS, setSelectedMarketVenue, type MarketVenue } from '../../utils/marketVenue';
import { normalizePreTradeHooksSettings, type PreTradeHooksSettings } from '../paper/preTradeHooksCore';
import { PAPER_LIMIT_BOUNDS, type PaperAccountConfig, type PaperRiskLimits } from '../paper/paperCore';
import { checkRiskChangeProposal, currentRiskValue, riskTargetLabel, RISK_TARGETS, type RiskTarget } from '../trade/riskChangeProposal';
import { loadExchangeLimits } from '../exchange/exchangeLimits';
import { appSettings, type AppSettings } from './agentSettingsHost';

export interface AgentSetting {
    key: string;
    label: string;
    /** What a value may be, in words the agent reads. */
    accepts: string;
    value: unknown;
    /** Why this value cannot be held; null when it can. */
    refuse: (next: unknown) => string | null;
    /** Absent on a card setting: only the trader's confirm writes one. */
    write?: (next: unknown) => unknown;
    /** The card's target, when a change needs the trader's yes. */
    card?: RiskTarget;
}

export const TRADER_ONLY: readonly string[] = [
    'exchange API keys, venue and demo/live mode, and adding or removing an exchange',
    'approving a real order',
    'Agent access itself: on/off, read or full, its token, and start at login',
    'AI provider keys and addresses, and adding or removing a provider',
    'adding, editing or removing an MCP server (an agent may switch a saved one on or off)',
    'resetting the paper account, restoring or deleting backups, clearing the journal, moving the data folder',
];

const bool = (key: string, label: string, value: boolean, write: (next: boolean) => unknown): AgentSetting => ({
    key, label, value, accepts: 'true or false',
    refuse: next => (typeof next === 'boolean' ? null : 'must be true or false'),
    write: next => write(next as boolean),
});

const num = (
    key: string, label: string, value: number, [min, max]: readonly [number, number], write: (next: number) => unknown, integer = false,
): AgentSetting => ({
    key, label, value, accepts: `${integer ? 'a whole number' : 'a number'} from ${min} to ${max}`,
    refuse: next => (typeof next === 'number' && next >= min && next <= max && (!integer || Number.isInteger(next))
        ? null : `must be ${integer ? 'a whole number' : 'a number'} from ${min} to ${max}`),
    write: next => write(next as number),
});

const oneOf = <T extends string>(key: string, label: string, value: T, options: readonly T[], write: (next: T) => unknown): AgentSetting => ({
    key, label, value, accepts: `one of: ${options.join(', ')}`,
    refuse: next => (options.includes(next as T) ? null : `must be one of: ${options.join(', ')}`),
    write: next => write(next as T),
});

const text = (key: string, label: string, value: string, max: number, note: string, write: (next: string) => unknown): AgentSetting => ({
    key, label, value, accepts: `text up to ${max} characters; ${note}`,
    refuse: next => (typeof next === 'string' && next.length <= max ? null : `must be text of at most ${max} characters`),
    write: next => write((next as string).trim()),
});

const PAPER_LABELS: Record<keyof PaperRiskLimits, string> = {
    startingBalanceUsd: 'starting balance (USD; used by the next account reset)', makerFeeBps: 'maker fee (bps)', takerFeeBps: 'taker fee (bps)',
    maxRiskPerTradePct: 'max risk per paper trade (%)', maxLeverage: 'max paper leverage (×)',
    maxConcurrentPositions: 'max concurrent paper positions', dailyDrawdownKillSwitchPct: 'daily drawdown kill switch (%)',
};
const WHOLE: ReadonlySet<string> = new Set(['maxLeverage', 'maxConcurrentPositions']);

const paper = async (): Promise<AgentSetting[]> => {
    const { getPaperAccount, updatePaperConfigForUser } = await import('../paper/PaperBrokerService');
    const { config } = await getPaperAccount();
    const save = (patch: Partial<PaperAccountConfig>) => updatePaperConfigForUser(patch);
    const hooks = getHarnessSettings().preTradeHooks;
    const hook = (patch: Partial<PreTradeHooksSettings>) =>
        saveHarnessSettings({ preTradeHooks: normalizePreTradeHooksSettings({ ...getHarnessSettings().preTradeHooks, ...patch }) });
    return [
        bool('paper.enabled', 'Paper Mode', config.enabled, enabled => save({ enabled })),
        bool('paper.allowAutonomousWatch', 'autonomous watch of paper orders', config.allowAutonomousWatch, allowAutonomousWatch => save({ allowAutonomousWatch })),
        ...(Object.keys(PAPER_LIMIT_BOUNDS) as (keyof PaperRiskLimits)[]).map(k =>
            num(`paper.${k}`, PAPER_LABELS[k], config[k], PAPER_LIMIT_BOUNDS[k], n => save({ [k]: n }), WHOLE.has(k))),
        bool('paper.blockCorrelatedHeat', 'refuse a paper trade that piles onto the same BTC-driven risk', hooks.blockCorrelatedHeat, blockCorrelatedHeat => hook({ blockCorrelatedHeat })),
        num('paper.maxCorrelatedHeatPct', 'max correlated risk (%)', hooks.maxCorrelatedHeatPct, [0.5, 20], maxCorrelatedHeatPct => hook({ maxCorrelatedHeatPct })),
        bool('paper.blockChopBreakout', 'refuse a paper breakout in a choppy market', hooks.blockChopBreakout, blockChopBreakout => hook({ blockChopBreakout })),
        bool('paper.blockExtremeFunding', 'refuse a paper trade into extreme funding', hooks.blockExtremeFunding, blockExtremeFunding => hook({ blockExtremeFunding })),
    ];
};

type HarnessSwitch = { [K in keyof HarnessSettings]-?: HarnessSettings[K] extends boolean ? K : never }[keyof HarnessSettings];
const harnessSwitch = (section: string, key: HarnessSwitch, label: string): AgentSetting =>
    bool(`${section}.${key}`, label, getHarnessSettings()[key], next => saveHarnessSettings({ [key]: next }));

type AppSwitch = { [K in keyof AppSettings]: AppSettings[K] extends readonly [boolean, unknown] ? K : never }[keyof AppSettings];
const appSwitch = (section: string, key: AppSwitch, label: string): AgentSetting =>
    bool(`${section}.${key}`, label, appSettings()[key][0], next => appSettings()[key][1](next));

const analysis = async (): Promise<AgentSetting[]> => {
    const s = getHarnessSettings();
    const [{ getIdleMotionEnabled, setIdleMotionEnabled }, { setHybridIntelligenceMirror }, { setSelfModMode }] = await Promise.all([
        import('../desk/idleMotion'), import('../trade/aiSettingProposal'), import('../selfMod/SelfModificationService'),
    ]);
    return [
        bool('analysis.hybridIntelligence', 'Hybrid Intelligence (live market data in the prompt)', appSettings().hybridIntelligence[0], (next) => {
            setHybridIntelligenceMirror(next);
            appSettings().hybridIntelligence[1](next);
        }),
        harnessSwitch('analysis', 'deskToolsEnabled', 'Desk Tools'),
        harnessSwitch('analysis', 'quantEngineEnabled', 'quant engine (verify tool)'),
        oneOf<MarketVenue>('analysis.marketVenue', 'market data venue', getSelectedMarketVenue(), MARKET_VENUE_OPTIONS.map(o => o.value), v => setSelectedMarketVenue(v)),
        bool('analysis.reduceMotion', 'reduce motion', !getIdleMotionEnabled(), next => setIdleMotionEnabled(!next)),
        harnessSwitch('analysis', 'alertBanners', 'alert banners'),
        harnessSwitch('analysis', 'alertSound', 'alert sound'),
        oneOf('analysis.sendWhileRunning', 'what Enter does while a turn runs', s.sendWhileRunning, ['steer', 'queue'], sendWhileRunning => saveHarnessSettings({ sendWhileRunning })),
        harnessSwitch('analysis', 'autoFoldTools', 'auto-fold tool work'),
        oneOf('analysis.responseEffort', 'default thinking effort', s.responseEffort, ['quality', 'fast'], responseEffort => saveHarnessSettings({ responseEffort })),
        oneOf('analysis.selfModification', "how far August's own AI may change itself", s.selfModificationMode, ['off', 'config'], mode => setSelfModMode(mode)),
    ];
};

const journal = async (): Promise<AgentSetting[]> => {
    const checklist = loadChecklistConfig();
    const user = getActiveUsername();
    const { isCaptureEnabled, setCaptureEnabled } = await import('../learning/trainingCapture');
    return [
        oneOf('journal.outcomeSettlement', 'what happens when August detects a win or loss', getHarnessSettings().outcomeSettlement, ['automatic', 'confirm', 'shadow'],
            outcomeSettlement => saveHarnessSettings({ outcomeSettlement })),
        appSwitch('journal', 'autoCapture', 'post-trade result capture'),
        appSwitch('journal', 'entryNotHitCapture', 'ask when an entry was not hit'),
        bool('journal.preTradeChecklist', 'pre-trade checklist at capture', checklist.enabled, enabled => saveChecklistConfig({ ...loadChecklistConfig(), enabled })),
        appSwitch('journal', 'algorithmicSummary', 'algorithmic summary'),
        appSwitch('journal', 'algorithmicInsights', 'algorithmic pattern insights'),
        num('journal.summaryCharLimit', 'summary character limit', appSettings().summaryCharLimit[0], [200, 5000], n => appSettings().summaryCharLimit[1](n), true),
        bool('journal.trainingCapture', 'record desk turns on this computer for training a future model', isCaptureEnabled(), setCaptureEnabled),
        ...getAutoJournalRules(user).map(r => journalRule(r.coin, r.policy)),
    ];
};

const journalRule = (coin: string, policy: AutoJournalPolicy): AgentSetting =>
    oneOf<AutoJournalPolicy>(`journal.rule.${coin}`, `log ${coin} setups without asking`, policy, ['ask', 'always', 'deny'], next => setAutoJournalRule(coin, next, getActiveUsername()));

const memory = async (): Promise<AgentSetting[]> => {
    const { isTraderLearningEnabled, setTraderLearningEnabled } = await import('../learning/traderLearner');
    return [
        appSwitch('memory', 'globalMemory', 'global memory'),
        bool('memory.generateFromChats', 'generate memory from chats', isTraderLearningEnabled(), next => setTraderLearningEnabled(next)),
        harnessSwitch('memory', 'sensitiveMemoryEnabled', 'include sensitive topics in memory'),
        harnessSwitch('memory', 'backgroundReviewEnabled', 'review turns for durable lessons'),
        harnessSwitch('memory', 'memoryDreamEnabled', 'periodic memory consolidation'),
    ];
};

const MAX_INSTRUCTIONS = 5;
const MAX_INSTRUCTION_WORDS = 3000;
type InstructionInput = { title?: unknown; content?: unknown; isActive?: unknown };
const words = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;

const instructions = async (): Promise<AgentSetting[]> => {
    const [{ PROMPT_REGISTRY }, prompts, strategies] = await Promise.all([
        import('../../constants/promptRegistry'), import('./PromptOverrideService'), import('../learning/strategyStore'),
    ]);
    const saved = prompts.getPromptOverrides();
    return [
        {
            key: 'instructions.custom', label: 'custom instructions (the whole list is replaced)',
            value: appSettings().customInstructions[0].general.map(({ title, content, isActive }) => ({ title, content, isActive })),
            accepts: `a list of up to ${MAX_INSTRUCTIONS} {title, content, isActive}, ${MAX_INSTRUCTION_WORDS} words in all`,
            refuse: (next) => {
                if (!Array.isArray(next) || next.length > MAX_INSTRUCTIONS) return `must be a list of at most ${MAX_INSTRUCTIONS}`;
                const rows = next as InstructionInput[];
                if (!rows.every(r => r && typeof r.title === 'string' && typeof r.content === 'string' && (r.isActive === undefined || typeof r.isActive === 'boolean'))) {
                    return 'each instruction needs a title and content (text), and isActive is true or false';
                }
                return rows.reduce((n, r) => n + words(r.content as string), 0) > MAX_INSTRUCTION_WORDS ? `must be at most ${MAX_INSTRUCTION_WORDS} words in all` : null;
            },
            write: (next) => {
                const [map, set] = appSettings().customInstructions;
                set({ ...map, general: (next as { title: string; content: string; isActive?: boolean }[]).map((r, i) => ({
                    id: map.general.find(old => old.title === r.title)?.id ?? `inst-${Date.now()}-${i}`,
                    title: r.title, content: r.content, isActive: r.isActive !== false,
                })) });
            },
        },
        ...PROMPT_REGISTRY.map(p => text(`prompt.${p.id}`, p.name, saved[p.id] ?? '', 60_000, 'empty means the built-in prompt',
            next => prompts.savePromptOverride(p.id, next, getActiveUsername()))),
        appSwitch('strategies', 'strategyBooks', 'use uploaded strategy books'),
        ...strategies.listStrategies().map(m => oneOf(`strategy.${strategies.strategySlug(m.name)}`, `strategy plan "${m.name}"`, m.status, ['draft', 'active', 'retired'],
            async (next) => {
                if (!await strategies.setStrategyStatus(strategies.strategySlug(m.name), next)) throw new Error('the notebook refused the write');
            })),
    ];
};

const models = async (): Promise<AgentSetting[]> => {
    const { chatModel, providers, updateProvider } = appSettings();
    const { isProviderReady } = await import('../../utils/providerUtils');
    const pairs = providers.filter(isProviderReady).flatMap(p => p.models.map(m => `${p.id}::${m}`));
    return [
        oneOf('models.active', 'default chat model (provider::model)', chatModel[0], pairs, next => chatModel[1](next)),
        ...providers.flatMap(p => [
            bool(`models.${p.id}.enabled`, `${p.name}: enabled`, p.isEnabled, isEnabled => updateProvider(p.id, { isEnabled })),
            oneOf(`models.${p.id}.selectedModel`, `${p.name}: selected model`, p.selectedModel, p.models, selectedModel => updateProvider(p.id, { selectedModel })),
            oneOf(`models.${p.id}.retryPolicy`, `${p.name}: retry policy`, p.retryPolicy ?? 'default', ['default', 'aggressive', 'off'], retryPolicy => updateProvider(p.id, { retryPolicy })),
        ]),
    ];
};

const mcp = async (): Promise<AgentSetting[]> => {
    const client = await import('./mcpClientService');
    if (!client.isMcpAvailable()) return [];
    return (await client.loadMcpServers()).map(server => bool(`mcp.${server.id}.enabled`, `MCP server "${server.name}"`, server.enabled, async (enabled) => {
        const res = await client.saveMcpServers((await client.loadMcpServers()).map(s => (s.id === server.id ? { ...s, enabled } : s)));
        if (!res.ok) throw new Error(res.error ?? 'the MCP server list could not be saved');
        void client.refreshMcpServers();
    }));
};

/** Real-trade limits: a value, and a card. The card's own check is the check here. */
const limits = async (): Promise<AgentSetting[]> => {
    const card = (target: RiskTarget, value: number | string): AgentSetting => ({
        key: `limits.${target}`, label: riskTargetLabel(target), value, accepts: 'a new value, proposed on a card the trader confirms', card: target,
        refuse: (next) => {
            const checked = checkRiskChangeProposal({ target, value: next, reason: 'check', currentValue: value });
            return checked.ok ? null : `was refused: ${checked.refused}`;
        },
    });
    // A vault that cannot be read must not hide the limits August holds itself.
    const exchange = await loadExchangeLimits().catch(() => []);
    return [...RISK_TARGETS.map(t => card(t, currentRiskValue(t) ?? '')), ...exchange.map(e => card(e.target, e.value))];
};

export const AGENT_SETTING_SECTIONS = { paper, limits, analysis, journal, memory, instructions, models, mcp } as const;
export type AgentSettingSection = keyof typeof AGENT_SETTING_SECTIONS;

/** The section a key belongs to, so one change does not read every store. */
export const sectionOf = (key: string): AgentSettingSection | null => {
    const head = key.split('.')[0];
    if (['instructions', 'prompt', 'strategy', 'strategies'].includes(head)) return 'instructions';
    return Object.hasOwn(AGENT_SETTING_SECTIONS, head) ? head as AgentSettingSection : null;
};

export const findAgentSetting = async (key: string): Promise<AgentSetting | undefined> => {
    const section = sectionOf(key);
    const hit = section && (await AGENT_SETTING_SECTIONS[section]()).find(s => s.key === key);
    // A coin with no rule yet has no row; its rule is "ask".
    const coin = /^journal\.rule\.([A-Z0-9]{2,24})$/.exec(key)?.[1];
    return hit || (coin ? journalRule(coin, 'ask') : undefined);
};
