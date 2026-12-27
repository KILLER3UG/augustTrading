import { getActiveUsername } from '../../../../utils/activeUser';
import { normalizeProfileName, resolveExistingProfileName } from '../../../infrastructure/profileDirectory';
import { isMemoryWriteAllowed } from '../../../learning/memorySwitch';
import { resolveMemoryTarget, type MemoryScope } from '../../../learning/sharedMemory/memoryTarget';
import type { DeskToolCall, DeskToolContext } from '../types';

/**
 * Which memory a call is about. The active profile's facts are in its open notebook. The memory shared by all profiles, and the
 * facts of other profiles, are in stores of their own.
 */

export interface MemoryStore<Scope extends MemoryScope = 'profile' | 'global'> {
    scope: Scope;
    profile: string;
}

/** Without a `store`, the call is about the active profile's notebook. */
type MemoryTarget<Scope extends MemoryScope> = { ok: true; store?: MemoryStore<Scope> } | { ok: false; error: string };

const activeProfile = (): string => getActiveUsername() || 'default';

const targetOf = (call: DeskToolCall, context: DeskToolContext) =>
    resolveMemoryTarget(call.arguments.scope, call.arguments.profile, context.profileUsername);

const existingProfile = async (requested: string): Promise<{ ok: true; name: string } | { ok: false; error: string }> => {
    const active = activeProfile();
    if (requested.toLowerCase() === active.toLowerCase()) return { ok: true, name: active };
    const normalized = normalizeProfileName(requested);
    if (!normalized.ok) return normalized;
    const { name } = normalized;
    const match = await resolveExistingProfileName(name);
    return match
        ? { ok: true, name: match }
        : { ok: false, error: `profile "${name}" does not exist — call profile_setup({"name":"${name}"}) first` };
};

export const findReadTarget = async (call: DeskToolCall, context: DeskToolContext): Promise<MemoryTarget<MemoryScope>> => {
    const { useScopedStore, scope, profile } = targetOf(call, context);
    if (!useScopedStore) return { ok: true };
    if (scope === 'global') return { ok: true, store: { scope, profile: activeProfile() } };
    const found = await existingProfile(profile);
    return found.ok ? { ok: true, store: { scope, profile: found.name } } : found;
};

/** Refused for a profile whose memory is turned off. The shared memory has no such switch. */
export const findWriteTarget = async (
    call: DeskToolCall,
    context: DeskToolContext,
): Promise<MemoryTarget<'profile' | 'global'>> => {
    const { scope, profile } = targetOf(call, context);
    if (scope === 'all') return { ok: false, error: 'scope must be "profile" or "global" for writes' };
    if (scope === 'global') return { ok: true, store: { scope, profile: activeProfile() } };
    const found = await existingProfile(profile);
    if (!found.ok) return found;
    if (!await isMemoryWriteAllowed(found.name)) {
        return { ok: false, error: `memory writes are turned off for profile "${found.name}"` };
    }
    return found.name === activeProfile() ? { ok: true } : { ok: true, store: { scope, profile: found.name } };
};
