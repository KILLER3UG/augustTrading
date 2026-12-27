/**
 * deskSettingsReaders — read-only snapshots of every clickable setup and
 * setting in August Trading, with secrets (API keys, MCP env/headers) masked
 * and zero mutation of the active user's in-memory caches.
 */

import { getActiveUsername } from '../../../../utils/activeUser';
import { getHarnessSettings, getSessionGuardConfig } from '../../../../utils/harnessSettings';
import { getSelectedMarketVenue } from '../../../market/ExchangeAdapterService';
import { getIdleMotionEnabled } from '../../../desk/idleMotion';
import { isTraderLearningEnabled } from '../../../learning/traderLearner';
import { getAutoJournalRules } from '../../../../utils/autoJournalRules';
import { getAllUsernames, getUserProfile } from '../../../infrastructure/dbService';
import { getPaperAccount } from '../../../paper/PaperBrokerService';
import { loadProviderConfigs } from '../../../infrastructure/ProviderConfigService';
import { activeModelPair } from '../../../infrastructure/ActiveModelConfig';
import { getBots, getGroups, type AgentBot } from '../../../agents/agentRoster';
import { getMcpStatus, isMcpAvailable, loadMcpServers } from '../../../infrastructure/mcpClientService';
import { readPromptOverridesForUser } from '../../../infrastructure/PromptOverrideService';
import { readStrategyDocsForUser } from '../../../infrastructure/StrategyService';
import { captureStatus } from '../../../learning/trainingData/captureStore';
import { getBackups } from '../../../infrastructure/BackupService';
import { getActiveSession } from '../../../trade/chatStore';
import { readChartIndicatorSettings } from '../../../trade/chartIndicatorSettings';

export const SETTINGS_READ_SECTIONS = [
    'all', 'analysis', 'risk', 'paper', 'memory', 'journal',
    'instructions', 'prompts', 'strategies', 'providers', 'roster', 'mcp', 'data', 'ui',
] as const;

export type SettingsReadSection = typeof SETTINGS_READ_SECTIONS[number];

const sanitizeBotForRead = (b: AgentBot): Record<string, unknown> => ({
    id: b.id,
    name: b.name,
    ...(b.title ? { title: b.title } : {}),
    ...(b.description ? { description: b.description } : {}),
    providerId: b.providerId,
    modelId: b.modelId,
    ...(b.memoryScope ? { memoryScope: b.memoryScope } : {}),
    ...(b.customPrompt ? { customPrompt: b.customPrompt } : {}),
    avatar: b.avatar.kind === 'upload' ? { kind: 'upload', shape: b.avatar.shape, hasImage: true } : b.avatar,
    createdAt: b.createdAt,
});

export async function readDeskSettingsSection(
    section: SettingsReadSection,
    targetUser: string,
    opts: { promptId?: string } = {},
): Promise<Record<string, unknown>> {
    const activeUser = getActiveUsername() || 'default';
    const isActiveTarget = targetUser.toLowerCase() === activeUser.toLowerCase();
    const harness = getHarnessSettings();
    const profile = await getUserProfile(targetUser).catch(() => null);
    const ps = profile?.settings;

    const readOne = async (sec: Exclude<SettingsReadSection, 'all'>): Promise<unknown> => {
        switch (sec) {
            case 'analysis':
                return {
                    hybridIntelligence: ps?.isHybridIntelligenceEnabled ?? false,
                    deskToolsEnabled: harness.deskToolsEnabled,
                    quantEngineEnabled: harness.quantEngineEnabled,
                    marketVenue: getSelectedMarketVenue(targetUser),
                    idleMotionEnabled: getIdleMotionEnabled(targetUser),
                    responseEffort: harness.responseEffort,
                    autoFoldTools: harness.autoFoldTools,
                    transcriptViewMode: harness.transcriptViewMode,
                    sendWhileRunning: harness.sendWhileRunning,
                    alertBanners: harness.alertBanners,
                    alertSound: harness.alertSound,
                };
            case 'risk':
                return {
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
                };
            case 'paper': {
                const acct = await getPaperAccount(targetUser);
                return {
                    profile: targetUser,
                    config: acct.config,
                    preTradeHooks: harness.preTradeHooks,
                };
            }
            case 'memory':
                return {
                    profile: targetUser,
                    globalMemoryEnabled: ps?.isGlobalMemoryEnabled !== false,
                    traderLearningEnabled: isTraderLearningEnabled(targetUser),
                    sensitiveMemoryEnabled: harness.sensitiveMemoryEnabled,
                    backgroundReviewEnabled: harness.backgroundReviewEnabled,
                    memoryDreamEnabled: harness.memoryDreamEnabled,
                };
            case 'journal':
                return {
                    profile: targetUser,
                    useAlgorithmicSummary: ps?.useAlgorithmicSummary ?? false,
                    useAlgorithmicInsights: ps?.useAlgorithmicInsights ?? false,
                    summaryCharLimit: ps?.summaryCharLimit ?? 4000,
                    autoJournalRules: getAutoJournalRules(targetUser),
                };
            case 'instructions':
                return {
                    profile: targetUser,
                    agentProfile: profile?.agentProfile ?? null,
                    activeFrameworks: ps?.activeFrameworks ?? [],
                    customInstructions: ps?.customInstructions?.general ?? [],
                };
            case 'prompts': {
                const { PROMPT_REGISTRY } = await import('../../../../constants/promptRegistry');
                const overrides = await readPromptOverridesForUser(targetUser);
                if (opts.promptId) {
                    const entry = PROMPT_REGISTRY.find(e => e.id === opts.promptId);
                    if (!entry) return { error: `Unknown prompt id "${opts.promptId}"`, availableIds: PROMPT_REGISTRY.map(e => e.id) };
                    return {
                        id: entry.id,
                        name: entry.name,
                        description: entry.description,
                        hasOverride: typeof overrides[entry.id] === 'string' && overrides[entry.id].trim().length > 0,
                        override: overrides[entry.id] ?? null,
                        defaultText: entry.fallback,
                    };
                }
                return {
                    profile: targetUser,
                    registryCount: PROMPT_REGISTRY.length,
                    modifiedIds: Object.keys(overrides).filter(k => (overrides[k] || '').trim().length > 0),
                    prompts: PROMPT_REGISTRY.map(e => ({
                        id: e.id,
                        name: e.name,
                        hasOverride: Boolean((overrides[e.id] || '').trim()),
                    })),
                };
            }
            case 'strategies': {
                const docs = await readStrategyDocsForUser(targetUser);
                return {
                    profile: targetUser,
                    strategiesEnabled: ps?.isStrategiesEnabled !== false,
                    docs: docs.map(d => ({
                        id: d.id,
                        sourceName: d.sourceName,
                        enabled: d.enabled,
                        charCount: d.charCount,
                        updatedAt: d.updatedAt,
                        summary: d.summary,
                    })),
                };
            }
            case 'providers': {
                const configs = await loadProviderConfigs();
                return {
                    activeModel: activeModelPair() || null,
                    providers: configs.map(c => ({
                        id: c.id,
                        name: c.name,
                        baseUrl: c.baseUrl,
                        apiFormat: c.apiFormat,
                        isEnabled: c.isEnabled,
                        hasApiKey: Boolean(c.apiKey && c.apiKey.trim().length > 0),
                        models: c.models,
                        selectedModel: c.selectedModel ?? null,
                        providerPreset: c.providerPreset ?? null,
                        contextWindowTokens: c.contextWindowTokens ?? null,
                    })),
                };
            }
            case 'roster':
                return {
                    profile: targetUser,
                    bots: getBots(targetUser).map(sanitizeBotForRead),
                    groups: getGroups(targetUser),
                };
            case 'mcp': {
                const available = isMcpAvailable();
                const servers = available ? await loadMcpServers(targetUser) : [];
                const statuses = available && isActiveTarget ? await getMcpStatus().catch(() => []) : [];
                return {
                    profile: targetUser,
                    available,
                    servers: servers.map(s => ({
                        id: s.id,
                        name: s.name,
                        transport: s.transport,
                        command: s.command ?? null,
                        args: s.args ?? [],
                        url: s.url ?? null,
                        allowWrites: s.allowWrites,
                        enabled: s.enabled,
                        envKeys: Object.keys(s.env ?? {}),
                        headerKeys: Object.keys(s.headers ?? {}),
                    })),
                    statuses,
                    ...(!isActiveTarget && available ? { note: 'Live MCP statuses apply to the active UI profile only.' } : {}),
                };
            }
            case 'data': {
                const [cap, backups] = await Promise.all([
                    captureStatus().catch(() => null),
                    getBackups(targetUser).catch(() => []),
                ]);
                return {
                    profile: targetUser,
                    trainingCapture: cap,
                    backupsCount: backups.length,
                    recentBackups: backups.slice(0, 5),
                };
            }
            case 'ui': {
                const allProfiles = await getAllUsernames().catch(() => []);
                const sess = getActiveSession();
                return {
                    activeUiProfile: activeUser,
                    allProfiles,
                    activeModel: activeModelPair() || null,
                    chartSymbol: sess?.symbol ?? null,
                    chartInterval: sess?.interval ?? null,
                    chartStudies: readChartIndicatorSettings(activeUser).visible,
                };
            }
        }
    };

    if (section === 'all') {
        const out: Record<string, unknown> = { activeUiProfile: activeUser, targetProfile: targetUser };
        for (const s of SETTINGS_READ_SECTIONS) {
            if (s === 'all') continue;
            out[s] = await readOne(s);
        }
        return out;
    }
    return {
        section,
        activeUiProfile: activeUser,
        targetProfile: targetUser,
        data: await readOne(section),
    };
}
