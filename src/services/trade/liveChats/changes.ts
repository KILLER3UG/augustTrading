/** Reading and changing the chats. */

import type { ChatSnapshot, LiveSession, SidebarMetaSnapshot } from '../chatStoreTypes';
import { ensureLoaded, saveSoon } from './saving';
import { currentSidebar, currentSnapshot, onChange, onSidebarChange, publish, replaceSession, state } from './state';
import { applyWaiting, queueChange } from './streaming';

export const subscribe = (listener: () => void): (() => void) => {
    ensureLoaded();
    return onChange(listener);
};

export const getSnapshot = (): ChatSnapshot => {
    ensureLoaded();
    return currentSnapshot();
};

/** For what the sidebar shows. Not called while an answer streams. */
export const subscribeSidebarMeta = (listener: () => void): (() => void) => onSidebarChange(listener);

export const getSidebarMetaSnapshot = (): SidebarMetaSnapshot => {
    ensureLoaded();
    return currentSidebar();
};

/** Tells the screens about a change and saves it. */
export const commit = (): void => {
    applyWaiting();
    publish();
    saveSoon();
};

/** Changes one chat and saves it. Text that waits to be painted goes in first, so the order stays right. */
export const mutate = (id: string, change: (s: LiveSession) => LiveSession): void => {
    ensureLoaded();
    applyWaiting(id);
    replaceSession(id, change);
    commit();
};

/** For the text of a running answer: painted at most once per frame, and not saved by itself. */
export const mutateEphemeral = (id: string, change: (s: LiveSession) => LiveSession): void => {
    ensureLoaded();
    queueChange(id, change);
};

/** The chat that is meant: the given one, or else the active one. Undefined when it is gone. */
export const sessionOrActive = (id?: string): LiveSession | undefined => {
    ensureLoaded();
    return state.sessions.find(s => s.id === (id ?? state.activeId));
};
