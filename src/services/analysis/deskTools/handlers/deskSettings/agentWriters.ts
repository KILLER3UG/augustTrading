import { parseApiFormat, type ProviderConfig } from '../../../../../types/provider';
import {
    getBots, getGroups, newId, removeBot, removeGroup, saveBot, saveGroup, updateBot, updateGroup, type BotMemoryScope,
} from '../../../../agents/agentRoster';
import { isMcpAvailable, loadMcpServers, refreshMcpServers, saveMcpServers } from '../../../../infrastructure/mcpClientService';
import { PREF_KEYS, setPreference } from '../../../../infrastructure/PreferencesService';
import {
    addModelToProvider, loadProviderConfigs, removeModelFromProvider, updateProviderConfig,
} from '../../../../infrastructure/ProviderConfigService';
import { getActiveUsername } from '../../../../../utils/activeUser';
import { booleanField, pickFields, textField, textList, trimmedField, type Patch } from './patchFields';
import { refuse, refuseUnsafeText, sectionNow, tellWindow, type SettingsChange, type SettingsWriter } from './settingsChange';

/** Changes to who works at the desk: AI providers and their models, the bots and their groups, and MCP servers. */

const pickActiveModel = async (patch: Patch, providers: ProviderConfig[]): Promise<object> => {
    const [pairProvider, ...pairModel] = textField(patch, 'pair')?.split('::') ?? [];
    const isPair = pairModel.length > 0;
    const providerId = textField(patch, 'providerId') ?? (isPair ? pairProvider : '');
    const model = textField(patch, 'modelId') ?? pairModel.join('::');
    const provider = providers.find(({ id }) => id === providerId);
    if (!providerId || !model || !provider) return refuse(`provider "${providerId}" not found or modelId missing`);
    if (provider.models.length > 0 && !provider.models.includes(model) && provider.selectedModel !== model) {
        refuse(`model "${model}" is not registered on provider "${providerId}"`);
    }
    const pair = `${providerId}::${model}`;
    await setPreference(PREF_KEYS.CASUAL_CHAT_MODEL, pair);
    try {
        localStorage.setItem(PREF_KEYS.CASUAL_CHAT_MODEL, pair);
    } catch {
        // The saved preference is the one that counts.
    }
    tellWindow('august:active-model-sync', { pair });
    return { activeModel: pair };
};

const isEnabledField = (patch: Patch): boolean | undefined => booleanField(patch, 'isEnabled', 'enabled');

const updateProvider = async (id: string, patch: Patch): Promise<void> => {
    const apiFormat = textField(patch, 'apiFormat');
    const isEnabled = isEnabledField(patch);
    const models = textList(patch.models);
    await updateProviderConfig(id, {
        ...pickFields(patch, { name: 'string', selectedModel: 'string', providerPreset: 'string', contextWindowTokens: 'number' }),
        ...(apiFormat === undefined ? {} : { apiFormat: parseApiFormat(apiFormat) }),
        ...(isEnabled === undefined ? {} : { isEnabled }),
        ...(models ? { models } : {}),
    });
};

/** Adding or removing a provider, its key and its address never get here: `whyTraderOnly` refuses them. */
export const writeProviders: SettingsWriter = async change => {
    const { action, patch } = change;
    const providers = await loadProviderConfigs();
    if (action === 'set_active_model') return pickActiveModel(patch, providers);

    if (action === 'update' || action === 'toggle') {
        const id = trimmedField(patch, 'id', 'providerId');
        const saved = providers.find(provider => provider.id === id) ?? refuse(`provider "${id}" not found`);
        if (action === 'update') await updateProvider(id, patch);
        else await updateProviderConfig(id, { isEnabled: isEnabledField(patch) ?? !saved.isEnabled });
    } else if (action === 'add_model' || action === 'remove_model') {
        const id = trimmedField(patch, 'providerId', 'id');
        const model = trimmedField(patch, 'modelId', 'model');
        if (!model || !providers.some(provider => provider.id === id)) refuse(`${action} needs existing providerId and modelId`);
        await (action === 'add_model' ? addModelToProvider : removeModelFromProvider)(id, model);
    } else {
        refuse(`unknown providers action "${action}"`);
    }
    tellWindow('august:providers-sync');
    return sectionNow('providers', change);
};

const MEMORY_SCOPES: readonly BotMemoryScope[] = ['global', 'personal', 'isolated'];

const memoryScopeField = (patch: Patch): BotMemoryScope | undefined =>
    MEMORY_SCOPES.find(scope => scope === textField(patch, 'memoryScope'));

const customPromptField = (patch: Patch): string | undefined => {
    const text = textField(patch, 'customPrompt');
    refuseUnsafeText(text ?? '');
    return text;
};

const memberIdsField = (patch: Patch): string[] | undefined => textList(patch.memberIds ?? patch.member_ids);

const addBot = ({ patch, user }: SettingsChange): object => {
    const name = trimmedField(patch, 'name');
    const providerId = trimmedField(patch, 'providerId');
    const modelId = trimmedField(patch, 'modelId');
    if (!name || !providerId || !modelId) refuse('add_bot needs name, providerId, modelId');
    const customPrompt = customPromptField(patch);
    const bot = {
        id: newId('bot'),
        name,
        title: textField(patch, 'title'),
        description: textField(patch, 'description'),
        providerId,
        modelId,
        memoryScope: memoryScopeField(patch),
        customPrompt,
        avatar: { kind: 'auto' as const },
        createdAt: new Date().toISOString(),
    };
    saveBot(bot, user);
    return { profile: user, bot };
};

const addGroup = ({ patch, user }: SettingsChange): object => {
    const memberIds = memberIdsField(patch) ?? [];
    if (memberIds.length === 0) refuse('add_group needs non-empty memberIds');
    const group = { id: newId('group'), name: textField(patch, 'name'), memberIds, createdAt: new Date().toISOString() };
    saveGroup(group, user);
    return { profile: user, group };
};

const updateSavedBot = (id: string, patch: Patch, user: string): void => {
    customPromptField(patch);
    const memoryScope = memoryScopeField(patch);
    updateBot(id, {
        ...pickFields(patch, {
            name: 'string', title: 'string', description: 'string', providerId: 'string', modelId: 'string', customPrompt: 'string',
        }),
        ...(memoryScope ? { memoryScope } : {}),
    }, user);
};

const updateSavedGroup = (id: string, patch: Patch, user: string): void => {
    const memberIds = memberIdsField(patch);
    updateGroup(id, { ...pickFields(patch, { name: 'string' }), ...(memberIds ? { memberIds } : {}) }, user);
};

export const writeRoster: SettingsWriter = async change => {
    const { action, patch, user } = change;
    const savedId = (kind: 'bot' | 'group', saved: Array<{ id: string }>): string => {
        const id = trimmedField(patch, 'id');
        return saved.some(item => item.id === id) && id ? id : refuse(`${kind} "${id}" not found`);
    };
    const botId = (): string => savedId('bot', getBots(user));
    const groupId = (): string => savedId('group', getGroups(user));
    switch (action) {
        case 'add_bot': return addBot(change);
        case 'add_group': return addGroup(change);
        case 'update_bot': updateSavedBot(botId(), patch, user); break;
        case 'remove_bot': removeBot(botId(), user); break;
        case 'update_group': updateSavedGroup(groupId(), patch, user); break;
        case 'remove_group': removeGroup(groupId(), user); break;
        default: refuse(`unknown roster action "${action}"`);
    }
    return sectionNow('roster', change);
};

/** Adding, editing or removing a server never gets here: `whyTraderOnly` refuses it. */
export const writeMcp: SettingsWriter = async change => {
    const { action, patch, user } = change;
    if (!isMcpAvailable()) refuse('outbound MCP servers require the August Desktop app');
    if (action === 'refresh') {
        if (user.toLowerCase() !== (getActiveUsername() || 'default').toLowerCase()) {
            refuse('mcp refresh only applies to the active UI profile');
        }
        await refreshMcpServers();
        return { refreshed: true, ...await sectionNow('mcp', change) };
    }
    if (action !== 'toggle') refuse(`unknown mcp action "${action}"`);
    const servers = await loadMcpServers(user);
    const id = trimmedField(patch, 'id');
    if (!servers.some(server => server.id === id)) refuse(`MCP server "${id}" not found`);
    const enabled = booleanField(patch, 'enabled');
    const saved = await saveMcpServers(
        servers.map(server => server.id === id ? { ...server, enabled: enabled ?? !server.enabled } : server),
        user,
    );
    return saved.ok ? sectionNow('mcp', change) : refuse(String(saved.error));
};
