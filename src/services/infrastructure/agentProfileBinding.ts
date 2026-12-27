/** Which trader profile a connected agent's call is for. */
import { getActiveUsername } from '../../utils/activeUser';

const named = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/**
 * The profile named in the request, then the one the session chose with `profile_use` or `profile_setup`, then the
 * default from the agent's own settings (`AUGUST_PROFILE`). Undefined means the profile on screen.
 */
export const requestedProfile = (params: Record<string, unknown>, boundProfile: string | undefined): string | undefined =>
    named(params.profile) ?? boundProfile ?? named(params.defaultProfile);

/** Whose memory a call may write to. A profile in the tool's own arguments comes first. */
export const memoryProfile = (args: Record<string, unknown>, requested: string | undefined): string =>
    named(args.profile) ?? requested ?? getActiveUsername();

/** The part of `status` that tells an agent which profiles there are. */
export const profileStatus = async (
    params: Record<string, unknown>,
    boundProfile: string | undefined,
): Promise<{ user: string; boundProfile?: string; profiles: string[] }> => {
    const { getAllUsernames } = await import('./dbService');
    const bound = requestedProfile(params, boundProfile);
    return {
        user: getActiveUsername(),
        ...(bound ? { boundProfile: bound } : {}),
        profiles: await getAllUsernames().catch(() => []),
    };
};
