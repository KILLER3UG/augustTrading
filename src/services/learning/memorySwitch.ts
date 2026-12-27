import { getActiveUsername } from '../../utils/activeUser';
import { getUserProfile } from '../infrastructure/dbService';

/** The trader's memory switch in Settings. When it is off, nothing may write a memory or a skill, not even in the
 *  background. A profile that cannot be read counts as on, which is the default. */
export const isMemoryWriteAllowed = async (username: string = getActiveUsername()): Promise<boolean> => {
    try {
        const profile = await getUserProfile(username);
        return profile?.settings?.isGlobalMemoryEnabled !== false;
    } catch {
        return true;
    }
};
