/**
 * The layout: `desk` shows chart and chat side by side, `chat` only the chat. Both are the same page, so switching
 * loses nothing. Stored per browser, not per profile.
 */

import { createEmitter } from './emitter';

export type WorkspaceLayout = 'desk' | 'chat';

const KEY = 'workspace_layout_v1';

let cache: WorkspaceLayout | null = null;
/** Layout changed. Live iteration: a subscriber added during notify is visited. */
const layoutChanges = createEmitter<WorkspaceLayout>({ snapshot: false });

const read = (): WorkspaceLayout => {
    try {
        return localStorage.getItem(KEY) === 'chat' ? 'chat' : 'desk';
    } catch {
        return 'desk';
    }
};

export const getWorkspaceLayout = (): WorkspaceLayout => {
    if (cache === null) cache = read();
    return cache;
};

export const setWorkspaceLayout = (mode: WorkspaceLayout): void => {
    if (mode === getWorkspaceLayout()) return;
    cache = mode;
    try {
        localStorage.setItem(KEY, mode);
    } catch { /* private mode: the mode still applies for the session */ }
    layoutChanges.emit(mode);
};

const toggleWorkspaceLayout = (): WorkspaceLayout =>
    (getWorkspaceLayout() === 'desk' ? 'chat' : 'desk') as WorkspaceLayout;

export const subscribeWorkspaceLayout = layoutChanges.subscribe;

/** Flip the mode and persist — used by the pill and the Alt+D chord. */
export const toggleWorkspaceLayoutPersisted = (): WorkspaceLayout => {
    const next = toggleWorkspaceLayout();
    setWorkspaceLayout(next);
    return next;
};
