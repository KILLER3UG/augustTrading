import { useAppState } from './useAppState';
import { useChatAndRuns } from './useChatAndRuns';
import { useDesk } from './useDesk';
import { useProfileAndRooms } from './useProfileAndRooms';

/**
 * Connects all parts of the app. React runs the hooks in the order they are written, and some fill a ref that a hook
 * further up reads, so keep the order (docs/engineering/conventions.md, "two idioms that look like mistakes").
 */
export const useApp = () => {
    const state = useAppState();
    const runs = useChatAndRuns(state);
    const profile = useProfileAndRooms(state, runs);
    const desk = useDesk(state, runs, profile);
    return { ...state, ...runs, ...profile, ...desk };
};

export type AppParts = ReturnType<typeof useApp>;
