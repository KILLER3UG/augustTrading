import type { UserSettings } from '../../../../../types/user';
import { getActiveUsername } from '../../../../../utils/activeUser';
import { getHarnessSettings, saveHarnessSettings, type HarnessSettings } from '../../../../../utils/harnessSettings';
import { filterMemoryWrite } from '../../../../../utils/memoryWriteFilters';
import { getUserProfile, saveUserProfile } from '../../../../infrastructure/dbService';
import type { Patch } from './patchFields';
import { readDeskSettings, type SettingsSection } from './readSections';

/** What the functions that change settings have in common. */

export interface SettingsChange {
    action: string;
    patch: Patch;
    /** The profile whose settings change. */
    user: string;
    /** The agent repeated that it is sure. */
    confirmed: boolean;
}

/** Makes one change and returns what the agent gets to see of it. */
export type SettingsWriter = (change: SettingsChange) => Promise<object>;

/** Thrown to refuse a change. The message is for the agent. */
export class Refused extends Error {}

export const refuse = (why: string): never => { throw new Refused(why); };

/** The usual answer: the section as it is after the change. */
export const sectionNow = (section: SettingsSection, { user }: SettingsChange): Promise<object> =>
    readDeskSettings(section, user);

export const saveHarness = (settings: Partial<HarnessSettings>): void => {
    if (Object.keys(settings).length > 0) saveHarnessSettings(settings);
};

/** Tells the open window about a change, so that the screen follows. */
export const tellWindow = (event: string, detail?: object): void => {
    if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
    try {
        window.dispatchEvent(new CustomEvent(event, { detail }));
    } catch {
        // The change is saved. Only the screen is late.
    }
};

export const saveProfileSettings = async (user: string, settings: Partial<UserSettings>): Promise<void> => {
    if (Object.keys(settings).length === 0) return;
    // An error of this read has to stop the save, which would else put default settings over the trader's own.
    const saved = await getUserProfile(user);
    await saveUserProfile(user, {
        settings: { ...(saved?.settings ?? { activeFrameworks: [] }), ...settings },
        updatedAt: new Date().toISOString(),
    });
    if (user.toLowerCase() === (getActiveUsername() || 'default').toLowerCase()) {
        tellWindow('august:settings-sync', { settings });
    }
};

/** For text that becomes part of a prompt. It passes the same filter as a memory. */
export const refuseUnsafeText = (text: string): void => {
    if (!text.trim()) return;
    const { refused, sensitive } = filterMemoryWrite(text);
    if (refused) refuse(refused);
    if (sensitive && getHarnessSettings().sensitiveMemoryEnabled !== true) {
        refuse('text contains sensitive-category content while sensitive memory is off');
    }
};
