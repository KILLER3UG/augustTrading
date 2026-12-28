import { useCallback, useEffect, useRef } from 'react';
import * as dbService from '../services/infrastructure/dbService';
import * as chatStore from '../services/trade/chatStore';
import { primeChatSessions } from '../services/trade/chatSessions';
import { showEmptyProfile } from './profileLoader/emptyProfile';
import { startProfileServices, stopOldProfileServices } from './profileLoader/profileServices';
import { readProfile, showProfile } from './profileLoader/showProfile';
import type { ProfileLoaderArgs } from './profileLoader/types';

interface UserProfileLoader {
    loadUserData: (username: string) => Promise<void>;
    /** Empties the app. With a name, the empty state is also saved as that profile. */
    resetAppState: (usernameToSave?: string | null) => Promise<void>;
}

/** Loads a profile into the app: at the start, and when the trader changes to another one. */
export const useUserProfileLoader = (args: ProfileLoaderArgs): UserProfileLoader => {
    const argsRef = useRef(args);
    argsRef.current = args;

    const hasLoadedRef = useRef(false);
    // Goes up with every load, so that a load can see whether it is still the newest.
    const loadSeqRef = useRef(0);

    const resetAppState = useCallback(
        (usernameToSave?: string | null) => showEmptyProfile(argsRef.current, usernameToSave),
        [],
    );

    const loadUserData = useCallback(async (username: string): Promise<void> => {
        const app = argsRef.current;
        const seq = ++loadSeqRef.current;
        const isStale = (): boolean => loadSeqRef.current !== seq;

        app.handleCancelAnalysis();
        app.setIsLoading(true);
        app.profileReadyRef.current = false;
        await stopOldProfileServices(username);
        app.setAutopilotResolutions({});

        try {
            const started = await startProfileServices(username, isStale);
            if (!started) return;

            const profile = await readProfile(username, isStale);
            if (isStale()) return;
            if (profile) await showProfile(app, profile, username, isStale);
            else await showEmptyProfile(app, username);
            if (isStale()) return;

            await primeChatSessions(username);
            // The first message already needs this profile's memory.
            await started.memoryReady;
            if (isStale()) return;

            app.setActiveUsername(username);
            sessionStorage.setItem('activeUsername', username);
            localStorage.setItem('last_active_user', username);
            chatStore.resetForUserSwitch();
            hasLoadedRef.current = true;
            app.setIsUserModalOpen(false);
            app.setIsLoading(false);
            app.profileReadyRef.current = true;
        } catch (error) {
            console.error('App: failed to load user data', error);
            // The newer load decides what is shown.
            if (isStale()) return;
            // The app may still hold the old profile's data. With the new name, that data would be saved under the
            // wrong profile, so the name stays and nothing is saved.
            app.setIsLoading(false);
            app.setIsUserModalOpen(false);
            app.profileReadyRef.current = false;
            app.toast.error(
                'Could not load that profile',
                `${username} was not opened because its data failed to load, so nothing was overwritten. `
                + 'Your previous session is unchanged — try again, or restore from a backup in Settings → Data.',
            );
        }
    }, []);

    useEffect(() => {
        let isMounted = true;
        const openLastProfile = async (): Promise<void> => {
            try {
                const users = await dbService.getAllUsernames();
                if (!isMounted) return;
                argsRef.current.setExistingUsernames(users);
                const lastUser = sessionStorage.getItem('activeUsername') || localStorage.getItem('last_active_user');
                if (lastUser && users.includes(lastUser)) {
                    void loadUserData(lastUser);
                    return;
                }
            } catch (error) {
                console.error('App: initialization failed', error);
                if (!isMounted) return;
            }
            // The first start, or the last profile was deleted: the trader chooses.
            if (!hasLoadedRef.current) argsRef.current.setIsUserModalOpen(true);
        };
        void openLastProfile();

        const onSwitch = (ev: Event): void => {
            const username = (ev as CustomEvent<{ username?: string }>).detail?.username;
            if (typeof username === 'string' && username.trim()) void loadUserData(username.trim());
        };
        window.addEventListener('august:switch-profile', onSwitch);
        return () => {
            isMounted = false;
            window.removeEventListener('august:switch-profile', onSwitch);
        };
    }, [loadUserData]);

    return { loadUserData, resetAppState };
};
