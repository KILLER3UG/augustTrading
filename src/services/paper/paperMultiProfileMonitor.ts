/**
 * Follows the open paper positions and orders of all profiles, not only the one on screen. It gets everything it needs
 * from `PaperBrokerService`, so that there is no circle of imports.
 */

import { getAllUsernames } from '../infrastructure/dbService';
import { getActiveUsername } from '../../utils/activeUser';
import type { PaperAccount, PaperOrderInput } from './paperCore';
import type { PaperFundingFrame } from './paperFundingCharge';
import type { PaperTick, PaperTickOptions } from './paperTick';
import type { PaperLiveFrame } from '../trade/futuresStreams';
import { catchUpMissedPaperCandles } from './paperCandleCatchup';

export interface MultiProfileSweepDeps {
    listUsers?: () => Promise<string[]>;
    getAccount: (username: string) => Promise<PaperAccount>;
    syncWs: (symbols: Set<string>) => void;
    liveTick: (symbol: string, nowMs: number, preferWs: boolean) => Promise<PaperTick | null>;
    readFunding?: (symbol: string) => Promise<PaperFundingFrame[]>;
    evaluateTick: (symbol: string, tick: Omit<PaperTick, 'symbol'>, username: string, opts: PaperTickOptions) => Promise<unknown>;
    sweepInvalidations: (account: PaperAccount, submitClose: (inp: PaperOrderInput) => Promise<unknown>) => Promise<unknown>;
    submitOrder: (inp: PaperOrderInput, username: string) => Promise<unknown>;
    /** Set false in unit tests that stub only live ticks without network candles. */
    skipCandleCatchup?: boolean;
}

export interface MultiProfileWsDeps {
    listUsers?: () => Promise<string[]>;
    getAccount: (username: string) => Promise<PaperAccount>;
    readFunding: (symbol: string) => Promise<PaperFundingFrame[]>;
    consumeFrame: (symbol: string) => PaperLiveFrame | null;
    toTick: (frame: PaperLiveFrame, nowMs: number, fundingFrames: PaperFundingFrame[]) => Omit<PaperTick, 'symbol'>;
    evaluateTick: (symbol: string, tick: Omit<PaperTick, 'symbol'>, username: string, opts: PaperTickOptions) => Promise<unknown>;
}

/** All profile names that exist on disk plus the currently active user. */
export const getAllProfileUsernames = async (): Promise<string[]> => {
    const active = getActiveUsername() || 'default';
    const stored = await getAllUsernames().catch(() => [] as string[]);
    return Array.from(new Set<string>([...stored, active]));
};

/** One round over all profiles. Each coin's price is loaded once. */
export const sweepAllProfilePaperAccounts = async (deps: MultiProfileSweepDeps): Promise<void> => {
    const users = await (deps.listUsers ? deps.listUsers() : getAllProfileUsernames());
    const exposedByUser: Array<{ username: string; account: PaperAccount; symbols: Set<string> }> = [];
    const allSymbols = new Set<string>();

    for (const username of users) {
        const account = await deps.getAccount(username);
        if (!account.config.enabled) continue;
        const symbols = new Set<string>([
            ...account.positions.map(p => p.symbol.trim().toUpperCase()),
            ...account.pendingOrders.map(o => o.symbol.trim().toUpperCase()),
        ]);
        if (symbols.size === 0) continue;
        exposedByUser.push({ username, account, symbols });
        for (const s of symbols) allSymbols.add(s);
    }

    // BTC too, so that a sudden BTC move against a trade is seen (`paperTradeWatchCore.ts`).
    deps.syncWs(allSymbols.size > 0 ? new Set([...allSymbols, 'BTCUSDT']) : allSymbols);
    if (allSymbols.size === 0) return;

    // First the candles missed while the app was closed or offline.
    if (!deps.skipCandleCatchup) {
        try {
            await catchUpMissedPaperCandles(
                exposedByUser.map(({ username, account }) => ({ username, account })),
                { readFunding: deps.readFunding, evaluateTick: deps.evaluateTick },
            );
        } catch { /* catch-up failure never blocks live tick sweep */ }
    }

    const nowMs = Date.now();
    const ticks = new Map<string, Omit<PaperTick, 'symbol'>>();
    for (const symbol of allSymbols) {
        const tick = await deps.liveTick(symbol, nowMs, true);
        if (!tick) continue;
        const { symbol: _ignored, ...fields } = tick;
        ticks.set(symbol, fields);
    }

    const captureLiveIndicators = typeof document !== 'undefined';
    for (const { username, symbols } of exposedByUser) {
        try {
            for (const symbol of symbols) {
                const fields = ticks.get(symbol);
                if (!fields) continue;
                await deps.evaluateTick(symbol, fields, username, { captureLiveIndicators });
            }
            await deps.sweepInvalidations(
                await deps.getAccount(username),
                inp => deps.submitOrder(inp, username),
            );
        } catch { /* isolate per-profile failure so other profiles still settle */ }
    }
};

/** Before a new order, the prices so far must reach all profiles with this coin, because they are cleared afterwards. */
export const evaluateCutFrameForAllProfiles = async (
    symbol: string,
    frame: PaperLiveFrame,
    deps: {
        listUsers?: () => Promise<string[]>;
        getAccount: (username: string) => Promise<PaperAccount>;
        readFunding: (symbol: string) => Promise<PaperFundingFrame[]>;
        toTick: (frame: PaperLiveFrame, nowMs: number, fundingFrames: PaperFundingFrame[]) => Omit<PaperTick, 'symbol'>;
        evaluateTick: (symbol: string, tick: Omit<PaperTick, 'symbol'>, username: string, opts: PaperTickOptions) => Promise<unknown>;
        captureLiveIndicators: boolean;
    },
): Promise<void> => {
    const sym = symbol.trim().toUpperCase();
    const users = await (deps.listUsers ? deps.listUsers() : getAllProfileUsernames());
    const holders: string[] = [];
    for (const username of users) {
        const account = await deps.getAccount(username);
        if (!account.config.enabled) continue;
        if ([...account.positions, ...account.pendingOrders].some(x => x.symbol.trim().toUpperCase() === sym)) {
            holders.push(username);
        }
    }
    if (holders.length === 0) return;
    const tick = deps.toTick(frame, Date.now(), await deps.readFunding(sym));
    for (const username of holders) {
        try {
            await deps.evaluateTick(sym, tick, username, { captureLiveIndicators: deps.captureLiveIndicators });
        } catch { /* isolate per-profile failure */ }
    }
};

/** Gives the arrived prices to every profile with these coins. Each is used once. */
export const drainWsTicksForAllProfiles = async (
    symbolsToCheck: string[],
    deps: MultiProfileWsDeps,
): Promise<void> => {
    if (symbolsToCheck.length === 0) return;
    const users = await (deps.listUsers ? deps.listUsers() : getAllProfileUsernames());
    const exposedBySymbol = new Map<string, string[]>();

    for (const username of users) {
        const account = await deps.getAccount(username);
        if (!account.config.enabled) continue;
        const held = new Set<string>([
            ...account.positions.map(p => p.symbol.trim().toUpperCase()),
            ...account.pendingOrders.map(o => o.symbol.trim().toUpperCase()),
        ]);
        for (const sym of symbolsToCheck) {
            if (!held.has(sym)) continue;
            const list = exposedBySymbol.get(sym) ?? [];
            list.push(username);
            exposedBySymbol.set(sym, list);
        }
    }

    const captureLiveIndicators = typeof document !== 'undefined';
    for (const [sym, holders] of exposedBySymbol) {
        const fundingFrames = await deps.readFunding(sym);
        const frame = deps.consumeFrame(sym);
        if (!frame) continue;
        const tick = deps.toTick(frame, Date.now(), fundingFrames);
        for (const username of holders) {
            try {
                await deps.evaluateTick(sym, tick, username, { captureLiveIndicators });
            } catch { /* isolate per-profile failure */ }
        }
    }
};
