/**
 * Where a paper account is kept: one saved copy per user, the last one read of each held in memory, and the screens
 * that want to know when it changes.
 *
 * Internal to the broker. The rest of the app goes through `PaperBrokerService.ts`, which has no way to write
 * an account that did not come from an order, a price update or the trader's own settings.
 */
import { getActiveUsername } from '../../utils/activeUser';
import { getPreference, setPreference } from '../infrastructure/PreferencesService';
import { loadPaperAccount } from './paperAccountLoad';
import { paperAccountView, type PaperAccount, type PaperAccountView, type PaperSettledTrade } from './paperCore';
import { heldSymbols, livePaperMarks } from './paperQuotes';

export const paperStoreKey = (username: string): string => `paper_account_v1_${username}`;

export const activePaperUser = (): string => getActiveUsername() || 'default';

// ── reading and writing ─────────────────────────────────────────────────────

let writeChain: Promise<unknown> = Promise.resolve();

/** Runs one change to the account at a time, so two fills cannot overwrite each other. Reads do not wait. */
export const withPaperWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(fn, fn);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
};

const lastSeen = new Map<string, PaperAccount>();

/** The account as last read or saved, without touching storage. Null before the first read. */
export const lastSeenPaperAccount = (username: string = activePaperUser()): PaperAccount | null =>
    lastSeen.get(username) ?? null;

export const getPaperAccount = async (
    username: string = activePaperUser(),
    nowMs: number = Date.now(),
): Promise<PaperAccount> => {
    const key = paperStoreKey(username);
    const account = await loadPaperAccount(await getPreference(key), username, key, nowMs);
    lastSeen.set(username, account);
    return account;
};

/** Call inside `withPaperWriteLock`, with an account read inside the same lock. */
export const persistPaperAccount = async (account: PaperAccount, username: string): Promise<void> => {
    lastSeen.set(username, account);
    await setPreference(paperStoreKey(username), JSON.stringify(account));
    // The screens show one user, but the monitor also saves the others' accounts.
    if (username !== activePaperUser()) return;
    for (const listener of accountListeners) {
        try { listener(account, username); } catch { /* a screen must not break a write */ }
    }
};

/** What a screen can show at once, at live prices, while it waits for a proper read. */
export const getCachedPaperAccountView = (
    username: string = activePaperUser(),
    nowMs: number = Date.now(),
): PaperAccountView | null => {
    const account = lastSeenPaperAccount(username);
    return account && paperAccountView(account, livePaperMarks(heldSymbols(account), '', null), nowMs);
};

// ── telling the rest of the app ─────────────────────────────────────────────

type AccountListener = (account: PaperAccount, username?: string) => void;
const accountListeners = new Set<AccountListener>();

export const subscribePaperAccount = (fn: AccountListener): (() => void) => {
    accountListeners.add(fn);
    return () => { accountListeners.delete(fn); };
};

type JournalSink = (settlements: PaperSettledTrade[]) => void;
const journalSinks = new Set<JournalSink>();

/**
 * Sends each closed trade of the user on screen to the Trade Log. A trade that closes while nothing listens, or for
 * another user, is not lost: the account keeps it, and `mergePaperSettlements` picks it up when that user is opened.
 */
export const registerPaperJournalSink = (fn: JournalSink): (() => void) => {
    journalSinks.add(fn);
    return () => { journalSinks.delete(fn); };
};

export const publishSettlements = (settlements: PaperSettledTrade[], username: string): void => {
    if (settlements.length === 0 || username !== activePaperUser()) return;
    for (const sink of journalSinks) {
        try { sink(settlements); } catch { /* the trade is already saved */ }
    }
};
