/**
 * A message sent while the workspace is still loading waits for it.
 *
 * The app is on screen a second or more before the workspace is read. A turn
 * sent in between was wiped by the load, or left in a conversation the load
 * replaced while the chat jumped to an empty one. It also ran before the
 * model's memory was there.
 */
const GIVE_UP_WAITING_MS = 30_000;

let opening: Promise<void> | null = null;
let open = (): void => {};
let giveUp: ReturnType<typeof setTimeout> | undefined;
const held = new Map<string, Promise<unknown>>();
const lastIn = new Map<string, Promise<unknown>>();

export const workspaceOpened = (): void => {
    clearTimeout(giveUp);
    opening = null;
    held.clear();
    lastIn.clear();
    open();
};

/** True while the load may still switch the chat by itself: what the trader has
 *  typed or attached by then is theirs, not left over from another chat. */
export const isWorkspaceOpening = (): boolean => opening !== null;

/** Called once, before the app mounts. A load that never ends must not keep a
 *  message forever, so the wait has a limit. */
export const workspaceOpening = (limitMs = GIVE_UP_WAITING_MS): void => {
    opening = new Promise(resolve => { open = resolve; });
    giveUp = setTimeout(workspaceOpened, limitMs);
};

/** The pending send, or null when nothing is loading and it can go now. The same
 *  text waits once (Enter pressed twice). Different texts in one chat go in
 *  order, each after the turn before it: a chat refuses a send while it answers. */
export const holdUntilOpen = <T>(chat: string, text: string, send: () => T | Promise<T>): Promise<T> | null => {
    if (!opening) return null;
    const key = `${chat}:${text}`;
    const waiting = held.get(key) as Promise<T> | undefined;
    if (waiting) return waiting;
    const next = (lastIn.get(chat) ?? opening).then(send);
    held.set(key, next);
    lastIn.set(chat, next.catch(() => undefined));
    return next;
};
