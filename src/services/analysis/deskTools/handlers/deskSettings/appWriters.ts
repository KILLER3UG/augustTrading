import { createBackup } from '../../../../infrastructure/BackupService';
import { getAllUsernames } from '../../../../infrastructure/dbService';
import { setCaptureEnabled } from '../../../../learning/trainingData/captureStore';
import { booleanField, textField, trimmedField, type Patch } from './patchFields';
import { refuse, sectionNow, tellWindow, type SettingsWriter } from './settingsChange';

/** Changes to the app around the desk: its data, and what is on screen. */

export const writeData: SettingsWriter = async change => {
    const { action, patch, user } = change;
    if (action === 'create_backup') return { backup: await createBackup(user) ?? refuse('backup failed') };
    if (action !== 'update' && action !== 'set_training_capture') {
        refuse(`unknown data action "${action}" (use update|set_training_capture|create_backup)`);
    }
    setCaptureEnabled(booleanField(patch, 'trainingCapture', 'enabled') ?? refuse('trainingCapture boolean is required'));
    return sectionNow('data', change);
};

const switchProfile = async (patch: Patch): Promise<object> => {
    const name = trimmedField(patch, 'name', 'profile');
    const username = (await getAllUsernames()).find(user => user.toLowerCase() === name.toLowerCase())
        ?? refuse(`profile "${name}" does not exist`);
    tellWindow('august:switch-profile', { username });
    return { switchedUiProfile: username };
};

const SETTINGS_TABS = new Set([
    'profile', 'general', 'models', 'journal', 'instructions', 'memory', 'actions', 'prompts', 'strategies', 'learn', 'skills', 'paper',
]);

/** Names that agents use for a tab, from the sections of this tool or from older versions of the app. */
const TAB_OF = new Map([
    ['analysis', 'general'], ['data', 'actions'], ['providers', 'models'], ['ai', 'models'],
    ['playbooks', 'strategies'], ['health', 'learn'],
]);

const openSettings = (section: string): object => {
    tellWindow('august:open-settings', { section });
    return { openedSettings: section };
};

const openSettingsTab = (patch: Patch): object => {
    const asked = (textField(patch, 'settingsSection', 'tab') ?? 'general').trim().toLowerCase();
    const tab = TAB_OF.get(asked) ?? asked;
    return SETTINGS_TABS.has(tab) ? openSettings(tab) : refuse(`unknown settings section "${asked}"`);
};

const openSurface = (patch: Patch): object => {
    const asked = trimmedField(patch, 'surface').toLowerCase();
    if (['journal', 'learn', 'skills'].includes(asked)) return openSettings(asked);
    const surface = asked === 'analyze' || asked === 'desk' ? 'trade' : asked;
    if (!['trade', 'agents', 'settings'].includes(surface)) {
        refuse('surface must be trade (analyze) | agents | settings | journal | learn | skills');
    }
    tellWindow('august:navigate-surface', { surface });
    return { surface };
};

export const writeUi: SettingsWriter = async ({ action, patch }) => {
    switch (action) {
        case 'switch_profile': return switchProfile(patch);
        case 'navigate_surface': case 'navigate': return openSurface(patch);
        case 'open_settings': return openSettingsTab(patch);
        case 'close_settings':
            tellWindow('august:close-settings');
            return { closedSettings: true };
        default: return refuse(`unknown ui action "${action}"`);
    }
};
