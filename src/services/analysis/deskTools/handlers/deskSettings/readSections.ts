import { activeModelPair } from '../../../../infrastructure/ActiveModelConfig';
import { getBackups } from '../../../../infrastructure/BackupService';
import { getAllUsernames, getUserProfile } from '../../../../infrastructure/dbService';
import { getMcpStatus, isMcpAvailable, loadMcpServers } from '../../../../infrastructure/mcpClientService';
import { readPromptOverridesForUser } from '../../../../infrastructure/PromptOverrideService';
import { loadProviderConfigs } from '../../../../infrastructure/ProviderConfigService';
import { readStrategyDocsForUser } from '../../../../infrastructure/StrategyService';
import type { UserProfile } from '../../../../../types/user';
import { getActiveUsername } from '../../../../../utils/activeUser';
import { getAutoJournalRules } from '../../../../../utils/autoJournalRules';
import { getHarnessSettings, getSessionGuardConfig, type HarnessSettings } from '../../../../../utils/harnessSettings';
import { getBots, getGroups, type AgentBot } from '../../../../agents/agentRoster';
import { getIdleMotionEnabled } from '../../../../desk/idleMotion';
import { isTraderLearningEnabled } from '../../../../learning/traderLearner';
import { captureStatus } from '../../../../learning/trainingData/captureStore';
import { getSelectedMarketVenue } from '../../../../market/ExchangeAdapterService';
import { getPaperAccount } from '../../../../paper/PaperBrokerService';
import { getActiveSession } from '../../../../trade/chatStore';
import { readChartIndicatorSettings } from '../../../../trade/chartIndicatorSettings';

/** August's settings as an agent sees them. Keys and secrets are never in here: only whether there is one, or its name. */

interface About {
    user: string;
    activeUser: string;
    /** The profile that is open in the app. Some things, such as the state of a server, only exist for that one. */
    isActive: boolean;
    harness: HarnessSettings;
    profile: UserProfile | null | undefined;
    /** Read this one prompt with its text, instead of the list. */
    promptId?: string;
}

const readPrompts = async ({ user, promptId }: About): Promise<object> => {
    const { PROMPT_REGISTRY } = await import('../../../../../constants/promptRegistry');
    const overrides = await readPromptOverridesForUser(user);
    const isChanged = (id: string): boolean => Boolean(overrides[id]?.trim());
    if (!promptId) {
        return {
            profile: user,
            registryCount: PROMPT_REGISTRY.length,
            modifiedIds: Object.keys(overrides).filter(isChanged),
            prompts: PROMPT_REGISTRY.map(({ id, name }) => ({ id, name, hasOverride: isChanged(id) })),
        };
    }
    const prompt = PROMPT_REGISTRY.find(({ id }) => id === promptId);
    if (!prompt) return { error: `Unknown prompt id "${promptId}"`, availableIds: PROMPT_REGISTRY.map(({ id }) => id) };
    return {
        id: prompt.id,
        name: prompt.name,
        description: prompt.description,
        hasOverride: isChanged(prompt.id),
        override: overrides[prompt.id] ?? null,
        defaultText: prompt.fallback,
    };
};

/** Without an uploaded picture, which would be a very long text. */
const readBot = ({ avatar, ...bot }: AgentBot): object => ({
    id: bot.id,
    name: bot.name,
    ...(bot.title ? { title: bot.title } : {}),
    ...(bot.description ? { description: bot.description } : {}),
    providerId: bot.providerId,
    modelId: bot.modelId,
    ...(bot.memoryScope ? { memoryScope: bot.memoryScope } : {}),
    ...(bot.customPrompt ? { customPrompt: bot.customPrompt } : {}),
    avatar: avatar.kind === 'upload' ? { kind: 'upload', shape: avatar.shape, hasImage: true } : avatar,
    createdAt: bot.createdAt,
});

const readMcp = async ({ user, isActive }: About): Promise<object> => {
    const available = isMcpAvailable();
    const servers = available ? await loadMcpServers(user) : [];
    return {
        profile: user,
        available,
        servers: servers.map(server => ({
            id: server.id,
            name: server.name,
            transport: server.transport,
            command: server.command ?? null,
            args: server.args ?? [],
            url: server.url ?? null,
            allowWrites: server.allowWrites,
            enabled: server.enabled,
            envKeys: Object.keys(server.env ?? {}),
            headerKeys: Object.keys(server.headers ?? {}),
        })),
        statuses: available && isActive ? await getMcpStatus().catch(() => []) : [],
        ...(available && !isActive ? { note: 'Live MCP statuses apply to the active UI profile only.' } : {}),
    };
};

const SECTIONS = {
    analysis: ({ user, harness, profile }) => ({
        hybridIntelligence: profile?.settings?.isHybridIntelligenceEnabled ?? false,
        deskToolsEnabled: harness.deskToolsEnabled,
        quantEngineEnabled: harness.quantEngineEnabled,
        marketVenue: getSelectedMarketVenue(user),
        idleMotionEnabled: getIdleMotionEnabled(user),
        responseEffort: harness.responseEffort,
        autoFoldTools: harness.autoFoldTools,
        transcriptViewMode: harness.transcriptViewMode,
        sendWhileRunning: harness.sendWhileRunning,
        alertBanners: harness.alertBanners,
        alertSound: harness.alertSound,
    }),
    risk: ({ harness }) => ({
        equityUsd: harness.equityUsd,
        riskPercent: harness.riskPercent,
        riskAmountUsd: harness.riskAmountUsd,
        defaultLeverage: harness.defaultLeverage,
        minEdgeR: harness.minEdgeR,
        guardPreset: harness.guardPreset ?? 'default',
        guardDailyLossPct: harness.guardDailyLossPct ?? null,
        guardMaxTradesPerDay: harness.guardMaxTradesPerDay ?? null,
        guardPostLossCooldownMin: harness.guardPostLossCooldownMin ?? null,
        guardStreakPause: harness.guardStreakPause ?? null,
        effectiveGuard: getSessionGuardConfig(),
        riskConstitution: harness.riskConstitution ?? '',
        outcomeSettlement: harness.outcomeSettlement,
        selfModificationMode: harness.selfModificationMode,
    }),
    paper: async ({ user, harness }) => ({
        profile: user,
        config: (await getPaperAccount(user)).config,
        preTradeHooks: harness.preTradeHooks,
    }),
    memory: ({ user, harness, profile }) => ({
        profile: user,
        globalMemoryEnabled: profile?.settings?.isGlobalMemoryEnabled !== false,
        traderLearningEnabled: isTraderLearningEnabled(user),
        sensitiveMemoryEnabled: harness.sensitiveMemoryEnabled,
        backgroundReviewEnabled: harness.backgroundReviewEnabled,
        memoryDreamEnabled: harness.memoryDreamEnabled,
    }),
    journal: ({ user, profile }) => ({
        profile: user,
        useAlgorithmicSummary: profile?.settings?.useAlgorithmicSummary ?? false,
        useAlgorithmicInsights: profile?.settings?.useAlgorithmicInsights ?? false,
        summaryCharLimit: profile?.settings?.summaryCharLimit ?? 4000,
        autoJournalRules: getAutoJournalRules(user),
    }),
    instructions: ({ user, profile }) => ({
        profile: user,
        agentProfile: profile?.agentProfile ?? null,
        activeFrameworks: profile?.settings?.activeFrameworks ?? [],
        customInstructions: profile?.settings?.customInstructions?.general ?? [],
    }),
    prompts: readPrompts,
    strategies: async ({ user, profile }) => ({
        profile: user,
        strategiesEnabled: profile?.settings?.isStrategiesEnabled !== false,
        docs: (await readStrategyDocsForUser(user))
            .map(({ id, sourceName, enabled, charCount, updatedAt, summary }) =>
                ({ id, sourceName, enabled, charCount, updatedAt, summary })),
    }),
    providers: async () => ({
        activeModel: activeModelPair() || null,
        providers: (await loadProviderConfigs()).map(provider => ({
            id: provider.id,
            name: provider.name,
            baseUrl: provider.baseUrl,
            apiFormat: provider.apiFormat,
            isEnabled: provider.isEnabled,
            hasApiKey: Boolean(provider.apiKey?.trim()),
            models: provider.models,
            selectedModel: provider.selectedModel ?? null,
            providerPreset: provider.providerPreset ?? null,
            contextWindowTokens: provider.contextWindowTokens ?? null,
        })),
    }),
    roster: ({ user }) => ({ profile: user, bots: getBots(user).map(readBot), groups: getGroups(user) }),
    mcp: readMcp,
    data: async ({ user }) => {
        const [trainingCapture, backups] = await Promise.all([
            captureStatus().catch(() => null),
            getBackups(user).catch(() => []),
        ]);
        return { profile: user, trainingCapture, backupsCount: backups.length, recentBackups: backups.slice(0, 5) };
    },
    ui: async ({ activeUser }) => {
        const allProfiles = await getAllUsernames().catch(() => []);
        const chat = getActiveSession();
        return {
            activeUiProfile: activeUser,
            allProfiles,
            activeModel: activeModelPair() || null,
            chartSymbol: chat?.symbol ?? null,
            chartInterval: chat?.interval ?? null,
            chartStudies: readChartIndicatorSettings(activeUser).visible,
        };
    },
} satisfies Record<string, (about: About) => object | Promise<object>>;

export type SettingsSection = keyof typeof SECTIONS;

export const SETTINGS_SECTIONS = Object.keys(SECTIONS) as SettingsSection[];

/** One section, or all of them. */
export const readDeskSettings = async (
    section: SettingsSection | 'all',
    user: string,
    promptId?: string,
): Promise<object> => {
    const activeUser = getActiveUsername() || 'default';
    const about: About = {
        user,
        activeUser,
        isActive: user.toLowerCase() === activeUser.toLowerCase(),
        harness: getHarnessSettings(),
        profile: await getUserProfile(user).catch(() => null),
        promptId,
    };
    const names = { activeUiProfile: activeUser, targetProfile: user };
    if (section !== 'all') return { section, ...names, data: await SECTIONS[section](about) };
    const all: Record<string, unknown> = { ...names };
    for (const name of SETTINGS_SECTIONS) all[name] = await SECTIONS[name](about);
    return all;
};
