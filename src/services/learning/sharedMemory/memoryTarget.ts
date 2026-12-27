/** Which memory a tool call means: a profile's own, the shared one, or both. */
import { getActiveUsername } from '../../../utils/activeUser';

export type MemoryScope = 'profile' | 'global' | 'all';

/** A named profile wins, then the agent's own, then the one that is open. `useScopedStore` is false only for the open one. */
export const resolveMemoryTarget = (
    rawScope: unknown, rawProfile: unknown, contextProfile?: string,
): { scope: MemoryScope; profile: string; useScopedStore: boolean } => {
    const active = getActiveUsername() || 'default';
    const asked = typeof rawScope === 'string' ? rawScope.trim().toLowerCase() : '';
    const scope = asked === 'global' || asked === 'all' ? asked : 'profile';
    const profile = (typeof rawProfile === 'string' && rawProfile.trim()) || contextProfile?.trim() || active;
    return { scope, profile, useScopedStore: scope !== 'profile' || profile !== active };
};
