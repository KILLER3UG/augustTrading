import { isRegisteredPromptId } from '../../../../../constants/promptIds';
import type { CustomInstruction, UserSettings } from '../../../../../types/user';
import { getUserProfile } from '../../../../infrastructure/dbService';
import {
    resetAllPromptOverridesForUser, resetPromptOverrideForUser, savePromptOverrideForUser, validatePromptOverride,
} from '../../../../infrastructure/PromptOverrideService';
import { deleteStrategyDocForUser, saveStrategyDocForUser, updateStrategyDocForUser } from '../../../../infrastructure/StrategyService';
import { booleanField, pickFields, textField, trimmedField, type Patch } from './patchFields';
import { refuse, refuseUnsafeText, saveProfileSettings, sectionNow, type SettingsChange, type SettingsWriter } from './settingsChange';

/** Changes to what August tells its models: the trader's instructions, the built-in prompts and the strategies. */

const withoutInstruction = (list: CustomInstruction[], { action, patch }: SettingsChange): CustomInstruction[] => {
    const id = trimmedField(patch, 'id');
    if (!id || !list.some(item => item.id === id)) refuse(`instruction "${id}" not found`);
    if (action === 'remove') return list.filter(item => item.id !== id);
    const active = booleanField(patch, 'isActive');
    return list.map(item => item.id === id ? { ...item, isActive: active ?? !item.isActive } : item);
};

const withInstruction = (list: CustomInstruction[], patch: Patch): CustomInstruction[] => {
    const id = trimmedField(patch, 'id') || `instr-${Date.now().toString(36)}`;
    const saved = list.find(item => item.id === id);
    const title = textField(patch, 'title')?.trim().slice(0, 100) ?? saved?.title ?? 'Desk Rule';
    const content = (textField(patch, 'content') ?? saved?.content ?? '').trim().slice(0, 4000);
    if (!content) refuse('instructions content is required');
    refuseUnsafeText(`${title}\n${content}`);
    const next = { id, title, content, isActive: booleanField(patch, 'isActive') ?? saved?.isActive ?? true };
    return saved ? list.map(item => item === saved ? next : item) : [...list, next];
};

export const writeInstructions: SettingsWriter = async change => {
    const { patch, user, action } = change;
    const list = (await getUserProfile(user))?.settings?.customInstructions?.general ?? [];
    const settings: Partial<UserSettings> = {};

    const frameworks = patch.frameworks ?? patch.activeFrameworks;
    if (Array.isArray(frameworks)) {
        const names = frameworks.map(name => String(name ?? '').trim().slice(0, 40)).filter(Boolean);
        settings.activeFrameworks = [...new Set(names)].slice(0, 12);
    }
    const isEdit = action === 'update' && (textField(patch, 'id') ?? textField(patch, 'content')) !== undefined;
    if (action === 'remove' || action === 'toggle') {
        settings.customInstructions = { general: withoutInstruction(list, change) };
    } else if (action === 'add' || isEdit) {
        settings.customInstructions = { general: withInstruction(list, patch) };
    } else if (!Array.isArray(frameworks) && action !== 'set_frameworks') {
        refuse('instructions requires frameworks or action add|update|toggle|remove');
    }
    await saveProfileSettings(user, settings);
    return sectionNow('instructions', change);
};

export const writePrompts: SettingsWriter = async ({ action, patch, user, confirmed }) => {
    if (action === 'reset_all') {
        if (!confirmed) refuse('prompts reset_all requires confirm: true');
        await resetAllPromptOverridesForUser(user);
        return { resetAll: true, profile: user };
    }
    const id = trimmedField(patch, 'id', 'promptId');
    if (!isRegisteredPromptId(id)) {
        refuse(`"${id}" is not a registered prompt id — call desk_settings_read({"section":"prompts"}) first`);
    }
    if (action === 'reset' || action === 'remove') {
        await resetPromptOverrideForUser(id, user);
        return { resetId: id, profile: user };
    }
    if (action !== 'set' && action !== 'update') refuse(`unknown prompts action "${action}" (use set|reset|reset_all)`);
    const text = textField(patch, 'content', 'text') ?? refuse('prompts set requires content');
    refuseUnsafeText(text);
    const warnings = validatePromptOverride(text);
    await savePromptOverrideForUser(id, text, user);
    return { id, profile: user, warnings };
};

const addStrategy = async ({ patch, user }: SettingsChange): Promise<object> => {
    const sourceName = trimmedField(patch, 'sourceName', 'name').slice(0, 120);
    const summary = trimmedField(patch, 'summary', 'content');
    if (!sourceName || !summary) refuse('strategies add needs sourceName and summary');
    refuseUnsafeText(`${sourceName}\n${summary}`);
    const now = Date.now();
    const id = `strategy_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const docs = await saveStrategyDocForUser({
        id, sourceName, summary,
        pageCount: 1,
        charCount: summary.length,
        createdAt: now,
        updatedAt: now,
        enabled: booleanField(patch, 'enabled') !== false,
    }, user);
    return { profile: user, id, count: docs.length };
};

const updateStrategy = async ({ patch, user }: SettingsChange): Promise<object> => {
    const id = trimmedField(patch, 'id') || refuse('strategies update needs id');
    const summary = textField(patch, 'summary', 'content');
    const sourceName = textField(patch, 'sourceName', 'name');
    if (summary !== undefined) refuseUnsafeText(summary);
    const found = await updateStrategyDocForUser(id, {
        ...(summary === undefined ? {} : { summary, charCount: summary.length }),
        ...pickFields(patch, { enabled: 'boolean' }),
        ...(sourceName === undefined ? {} : { sourceName }),
    }, user);
    return found ? { profile: user, id } : refuse(`strategy "${id}" not found`);
};

const removeStrategy = async ({ patch, user }: SettingsChange): Promise<object> => {
    const id = trimmedField(patch, 'id') || refuse('strategies remove needs id');
    return await deleteStrategyDocForUser(id, user) ? { profile: user, removedId: id } : refuse(`strategy "${id}" not found`);
};

export const writeStrategies: SettingsWriter = async change => {
    const { action, patch, user } = change;
    const allOn = booleanField(patch, 'strategiesEnabled', 'isStrategiesEnabled');
    if (allOn !== undefined || action === 'set_enabled') {
        const strategiesEnabled = allOn ?? booleanField(patch, 'enabled') ?? refuse('strategies set_enabled requires boolean enabled');
        await saveProfileSettings(user, { isStrategiesEnabled: strategiesEnabled });
        if (action === 'set_enabled' || (action === 'update' && !textField(patch, 'id'))) return { profile: user, strategiesEnabled };
    }
    switch (action) {
        case 'add': return addStrategy(change);
        case 'update': return updateStrategy(change);
        case 'remove': case 'delete': return removeStrategy(change);
        default: return refuse(`unknown strategies action "${action}" (use set_enabled|add|update|remove)`);
    }
};
