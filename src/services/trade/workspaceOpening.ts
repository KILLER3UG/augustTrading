/**
 * A message sent while the app is still loading waits until it is done. Otherwise loading would wipe it, and the model
 * would have no memory yet.
 */
const GIVE_UP_WAITING_MS = 30_000;

let opening: Promise<void> | null = null;
let open = (): void => {};
let giveUp: ReturnType<typeof setTimeout> | undefined;
const held = new Map<string, Promise<unknown>>();
const lastIn = new Map<string, Promise<unknown>>();
/** The chat each surface's first held message went to. */
const home = new Map<string, string>();

/** The open chat, and what to do with a message whose chat is no longer open. */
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

/** True while loading can still change the chat. What was typed until then belongs to the trader and stays. */
export const isWorkspaceOpening = (): boolean => opening !== null;

/** Called once, before the app mounts. A load that never ends must not keep a
 *  message forever, so the wait has a limit. */
export const workspaceOpening = (limitMs = GIVE_UP_WAITING_MS): void => {
    opening = new Promise(resolve => { open = resolve; });
    giveUp = setTimeout(workspaceOpened, limitMs);
};

/**
 * The waiting message, or null when it can go now. The same text waits only once. Several in a chat go one after
 * another. If the trader has opened another chat by then, `keep` gets the rest, so that nothing goes to the wrong chat.
 */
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
