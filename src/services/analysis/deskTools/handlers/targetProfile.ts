import { getActiveUsername } from '../../../../utils/activeUser';
import { normalizeProfileName, resolveExistingProfileName } from '../../../infrastructure/profileDirectory';

/** The profile a tool should work on: the one it was asked for, else the one of this conversation, else the active one. */
export const resolveExistingTargetProfile = async (
    rawProfile: unknown,
    contextProfile?: string,
): Promise<{ ok: true; username: string } | { ok: false; error: string }> => {
    const requested = [rawProfile, contextProfile]
        .map(name => typeof name === 'string' ? name.trim() : '')
        .find(name => name !== '');
    const active = getActiveUsername() || 'default';
    if (!requested || requested.toLowerCase() === active.toLowerCase()) return { ok: true, username: active };
    const normalized = normalizeProfileName(requested);
    if (!normalized.ok) return normalized;
    const { name } = normalized;
    const match = await resolveExistingProfileName(name);
    return match
        ? { ok: true, username: match }
        : { ok: false, error: `profile "${name}" does not exist yet — call profile_setup({"name":"${name}"}) or profile_create({"name":"${name}"}) first` };
};
