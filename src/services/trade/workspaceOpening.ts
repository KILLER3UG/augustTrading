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
/** The chat each surface's first held message went to. */
const home = new Map<string, string>();

/** Where messages go: the chat on screen, and what to do with a later message
 *  when that is no longer the chat it was written in. */
interface HeldHome<T> {
    where: () => string;
    keep: (home: string) => T;
    /** The message itself opens the chat the next ones belong to (`/handoff`). */
    moves?: boolean;
}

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
 *  order, each after the turn before it: a chat refuses a send while it answers.
 *  The turn before can take a minute. If the trader opened another chat by then,
 *  `keep` gets the rest: they never land in a chat they were not written for. */
export const holdUntilOpen = <T>(chat: string, text: string, send: () => T | Promise<T>, at?: HeldHome<T>): Promise<T> | null => {
    if (!opening) return null;
    const key = `${chat}:${text}`;
    const waiting = held.get(key) as Promise<T> | undefined;
    if (waiting) return waiting;
    const before = lastIn.get(chat);
    const go = async (): Promise<T> => {
        const result = await send();
        if (at?.moves) home.set(chat, at.where());
        return result;
    };
    const next = before
        ? before.then(() => {
            const first = home.get(chat);
            return at && first && at.where() !== first ? at.keep(first) : go();
        })
        : opening.then(() => { if (at) home.set(chat, at.where()); return go(); });
    held.set(key, next);
    lastIn.set(chat, next.catch(() => undefined));
    return next;
};
