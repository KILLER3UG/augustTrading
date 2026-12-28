/**
 * The paper broker: places paper orders, applies price updates, and is the only way the rest of the app reaches
 * the paper account. The rules and the arithmetic are in the pure files beside it.
 *
 * No agent may improve its own record, so nothing here sets the balance or edits a closed trade. The trader
 * resets the account and changes its limits from Settings; an agent the trader has connected may change the
 * limits too (`agentSettingsCatalog.ts`), but August's own tools may not.
 */

import { ensureKnownSymbol, fetchMarkIndex } from '../analysis/MarketDataService';
import { cutPaperLiveFrame, getPaperLiveFrame, PAPER_FRAME_FRESH_MS } from '../trade/futuresStreams';
import { setPreference } from '../infrastructure/PreferencesService';
import { getCachedRegime } from '../trade/marketReadCache';
import { getHarnessSettings } from '../../utils/harnessSettings';
import {
    activePaperUser, getPaperAccount, paperStoreKey, persistPaperAccount, publishSettlements, withPaperWriteLock,
} from './paperAccountStore';
import {
    createPaperAccount, normalizePaperConfig, paperAccountView, paperEquity, PAPER_ORDER_ACTIONS, refuse,
    type PaperAccount, type PaperAccountConfig, type PaperAccountView, type PaperOrderInput, type PaperPosition,
    type PaperReceipt,
} from './paperCore';
import { attachPaperEntryContext } from './paperEntryContext';
import { readPaperFunding } from './paperFunding';
import type { PaperFundingFrame } from './paperFundingCharge';
import {
    enrichOrderIndicators, enrichTickIndicators, type IndicatorSnapshotProvider, type PaperIndicatorStoreOps,
} from './paperIndicatorCapture';
import { archiveFinishedTrades } from './paperNotes';
import { evaluateCutFrameForAllProfiles } from './paperMultiProfileMonitor';
import { finitePositive } from './paperNumbers';
import { placePaperOrder } from './paperOrders';
import { paperPlanGate } from './paperPlanGate';
import { heldSymbols, livePaperMarks, livePaperQuote, priceUpdateFrom, type PaperLiveQuote, type PaperPriceUpdate } from './paperQuotes';
import { evaluatePaperTick as applyTick, type PaperTickOutcome } from './paperTick';
import { ingestPaperWatchTick } from './paperTradeWatchBus';
import { evaluatePreTradeHooks, type PreTradeHooksSettings } from './preTradeHooksCore';

export { getPaperCorruptionWarning, resetPaperCorruptionWarning, type PaperCorruptionWarning } from './paperCorruption';
export { getCachedPaperAccountView, getPaperAccount, registerPaperJournalSink, subscribePaperAccount } from './paperAccountStore';

type Prices = Readonly<Record<string, number>>;

const indicatorStore = (username: string): PaperIndicatorStoreOps => ({
    username,
    withWriteLock: withPaperWriteLock,
    getAccount: getPaperAccount,
    persistAccount: persistPaperAccount,
    publishSettlements: settlements => publishSettlements(settlements, username),
});

// ── placing an order ────────────────────────────────────────────────────────

/** Everything here is optional and only for tests, except `username` and `preCommitGuard`. The app uses live prices and the clock. */
export interface SubmitPaperOrderDeps {
    username?: string;
    nowMs?: number;
    nextId?: (prefix: string) => string;
    quoteProvider?: (symbol: string) => Promise<PaperLiveQuote>;
    knownSymbol?: (symbol: string) => Promise<boolean>;
    fundingRate?: number | null;
    fundingFrames?: ReadonlyArray<PaperFundingFrame>;
    markPrices?: Prices;
    preTradeHooks?: PreTradeHooksSettings;
    regime?: string | null;
    betaOverrides?: Readonly<Record<string, number>>;
    indicatorProvider?: IndicatorSnapshotProvider;
    /** Asked just before the order is placed, with the account as it is then. A reason stops the order. */
    preCommitGuard?: (account: PaperAccount) => string | null;
}

const isOpening = (input: PaperOrderInput): boolean => input.action === 'open_market' || input.action === 'open_limit';
const cleanSymbol = (input: PaperOrderInput): string => String(input.symbol ?? '').trim().toUpperCase();

/** Indicators are read from the live market only in the running app, never with a test's made-up prices. */
const readsLiveMarket = (deps: SubmitPaperOrderDeps): boolean =>
    !deps.quoteProvider && !deps.knownSymbol && !deps.markPrices && typeof document !== 'undefined';

/** The prices an order is judged on, or null when it needs a live price and there is none. */
const priceOrder = async (
    input: PaperOrderInput,
    held: PaperPosition | undefined,
    deps: SubmitPaperOrderDeps,
): Promise<PaperLiveQuote | null> => {
    const ask = (symbol: string): Promise<PaperLiveQuote | null> =>
        (deps.quoteProvider ?? livePaperQuote)(symbol).catch(() => null);
    if (input.action === 'open_market' || input.action === 'close') return ask(cleanSymbol(input));
    if (held && input.stop_loss !== undefined) {
        // A price only lets the stop move into profit; without one the stop must stay behind the entry.
        const live = await ask(held.symbol);
        return { quote: live?.quote ?? {}, mark: live?.mark ?? null };
    }
    return { quote: {}, mark: Number.isFinite(input.entry_price) ? input.entry_price as number : null };
};

/**
 * Before an order opens, apply the price moves so far to what every user already holds in that coin. Those moves are
 * from before the new order, so they must not fill it or stop it out.
 */
const applyEarlierMoves = async (symbol: string, deps: SubmitPaperOrderDeps): Promise<void> => {
    const frame = cutPaperLiveFrame(symbol);
    if (!frame) return;
    await evaluateCutFrameForAllProfiles(symbol, frame, {
        getAccount: getPaperAccount,
        readFunding: readPaperFunding,
        toTick: priceUpdateFrom,
        evaluateTick: evaluatePaperTick,
        captureLiveIndicators: readsLiveMarket(deps),
    });
};

const refuseUnknownCoin = async (input: PaperOrderInput, deps: SubmitPaperOrderDeps): Promise<PaperReceipt | null> => {
    if (typeof input.symbol !== 'string') return null;
    const symbol = cleanSymbol(input);
    if (deps.knownSymbol) {
        return await deps.knownSymbol(symbol)
            ? null
            : refuse('unknown_symbol', `symbol "${input.symbol}" is not a TRADING USDT perpetual in the live universe`);
    }
    if (!symbol) return null;
    try {
        await ensureKnownSymbol(symbol);
        return null;
    } catch (error) {
        return refuse('unknown_symbol', error instanceof Error ? error.message : 'unknown symbol');
    }
};

/** An opening order that has been built but not saved yet. */
interface BuiltOrder {
    before: PaperAccount;
    receipt: PaperReceipt & { account: PaperAccount };
    price: PaperLiveQuote;
    marks: Prices;
}

/** Runs the trader's pre-trade rules on a built order. Returns why it is blocked, or records how it was entered and returns the warnings. */
const checkOpeningOrder = (
    { before, receipt, price, marks }: BuiltOrder,
    input: PaperOrderInput,
    deps: SubmitPaperOrderDeps,
    nowMs: number,
): { blocked?: string; warnings: string[] } => {
    const symbol = cleanSymbol(input);
    const equity = paperEquity(before, marks);
    const builtPos = receipt.account.positions.find(p => p.id === receipt.positionId);
    const builtOrder = receipt.account.pendingOrders.find(o => o.id === receipt.orderId);
    const builtRiskUsd = (builtPos ?? builtOrder)?.riskUsd;
    const askedRiskPct = finitePositive(input.risk_pct) ? input.risk_pct : before.config.maxRiskPerTradePct;
    const riskPct = finitePositive(builtRiskUsd) && equity > 0 ? (builtRiskUsd / equity) * 100 : askedRiskPct;
    const frame = getPaperLiveFrame(symbol, PAPER_FRAME_FRESH_MS, nowMs);
    const fundingRate = price.fundingRate ?? frame?.fundingRate ?? null;
    const regime = deps.regime !== undefined ? deps.regime : getCachedRegime(symbol, nowMs);

    const rules = evaluatePreTradeHooks({
        hooks: deps.preTradeHooks ?? getHarnessSettings().preTradeHooks,
        positions: before.positions,
        equityUsd: equity,
        candidate: {
            symbol,
            side: input.side === 'short' ? 'short' : 'long',
            riskPct,
            thesis: input.thesis,
            skillSlug: input.skill_slug,
        },
        regime,
        fundingRate,
        betaOverrides: deps.betaOverrides,
        overrideGates: input.override_gates,
    });
    if (!rules.ok) return { blocked: rules.reason, warnings: [] };

    attachPaperEntryContext({
        input, symbol, builtPos, builtOrder, builtRiskUsd, equity, nowMs, fundingRate, regime,
        openPositionsAtEntry: before.positions.length,
        correlatedBetaHeatPct: rules.heat.projectedNetBetaHeatPct,
        fillFallback: receipt.fillFallback,
        quote: price.quote,
        // A limit order's own price is not the market's.
        mark: input.action === 'open_limit' ? frame?.mark ?? null : price.mark,
    });
    return { warnings: rules.advisorySignals };
};

/** Places one order. A refused order leaves the saved account as it was. */
export const submitPaperOrder = async (
    order: PaperOrderInput,
    deps: SubmitPaperOrderDeps = {},
): Promise<PaperReceipt> => {
    const username = deps.username ?? activePaperUser();
    const nowMs = deps.nowMs ?? Date.now();
    if (!PAPER_ORDER_ACTIONS.includes(order.action)) {
        return refuse('unknown_action', `unsupported paper_order action "${String(order.action)}"`);
    }
    // A close or a moved stop is for the position's coin, whatever coin the caller named.
    const held = order.action === 'close' || order.action === 'modify_sl_tp'
        ? (await getPaperAccount(username, nowMs)).positions.find(p => p.id === order.position_id)
        : undefined;
    const input = held ? { ...order, symbol: held.symbol } : order;

    const live = await priceOrder(input, held, deps);
    if (!live) return refuse('quote_unavailable', 'live market quote unavailable — refusing to price a fill');
    const price: PaperLiveQuote = {
        ...live,
        fundingRate: deps.fundingRate !== undefined ? deps.fundingRate : live.fundingRate,
    };
    const fundingFrames = deps.fundingFrames ?? live.fundingFrames;
    if (isOpening(input)) await applyEarlierMoves(cleanSymbol(input), deps);

    return withPaperWriteLock(async () => {
        const account = await getPaperAccount(username, nowMs);
        const objection = deps.preCommitGuard?.(account);
        if (objection) return refuse('pre_commit_guard_refused', objection);
        if (input.action === 'annotate') {
            const { account: noted, ...receipt } = placePaperOrder({ account, input, quote: {}, nowMs });
            if (noted) await persistPaperAccount(noted, username);
            return receipt;
        }
        if (!account.config.enabled) {
            return refuse('paper_mode_disabled', 'Paper Mode is off in Settings — no order was placed');
        }
        const unknownCoin = await refuseUnknownCoin(input, deps);
        if (unknownCoin) return unknownCoin;
        const plan = isOpening(input) ? paperPlanGate(input, price.mark) : { ok: true, warnings: [] };
        if (!plan.ok) return { ok: false, error: 'plan_refused', reason: plan.reason };

        const marks: Prices = {
            ...livePaperMarks(heldSymbols(account), cleanSymbol(input), price.mark),
            ...(deps.markPrices ?? {}),
        };
        const viewOf = (of: PaperAccount): PaperAccountView => paperAccountView(of, marks, nowMs);
        const receipt = placePaperOrder({
            account, input, nowMs, fundingFrames,
            quote: price.quote,
            nextId: deps.nextId,
            fundingRate: price.fundingRate,
            markPrices: marks,
        });
        if (!receipt.ok || !receipt.account) return { ...receipt, view: viewOf(account) };
        const next = receipt.account;
        const warnings = [...plan.warnings];
        if (isOpening(input)) {
            const { blocked, warnings: overridden } = checkOpeningOrder({ before: account, receipt: { ...receipt, account: next }, price, marks }, input, deps, nowMs);
            if (blocked !== undefined) {
                return { ok: false, error: 'pre_trade_hook_blocked', reason: blocked, view: viewOf(account) };
            }
            warnings.push(...overridden);
        }
        await enrichOrderIndicators({
            action: input.action,
            account: next,
            positionId: receipt.positionId,
            orderId: receipt.orderId,
            settlements: receipt.settlements,
            nowMs,
            provider: deps.indicatorProvider,
            liveCapture: readsLiveMarket(deps),
            ops: indicatorStore(username),
        });
        await persistPaperAccount(next, username);
        publishSettlements(receipt.settlements ?? [], username);
        ingestPaperWatchTick({
            profile: username, account: next, symbol: cleanSymbol(input), nowMs,
            // For a waiting limit or a moved stop, `price` can hold the order's own price.
            markPrice: input.action === 'open_market' || input.action === 'close' ? price.mark : null,
            tickEvents: receipt.events,
            settlements: receipt.settlements,
        });
        return {
            ...receipt,
            view: viewOf(next),
            ...(warnings.length ? { message: [...warnings, receipt.message ?? ''].filter(Boolean).join(' · ') } : {}),
        };
    });
};

// ── applying a price update ─────────────────────────────────────────────────

/** What a price update can change without an event: the daily loss state and each position's high and low. */
const quietState = (account: PaperAccount): string => JSON.stringify([
    account.killSwitchActive, account.dayKey, account.dayStartEquityUsd,
    account.positions.map(p => [p.id, p.highPrice, p.lowPrice]),
]);

export const evaluatePaperTick = async (
    symbol: string,
    tick: PaperPriceUpdate,
    username: string = activePaperUser(),
    deps?: {
        indicatorProvider?: IndicatorSnapshotProvider;
        captureLiveIndicators?: boolean;
        /** For past candles: their prices are not live, so nobody is told and nothing is reviewed. */
        skipWatchBus?: boolean;
    },
): Promise<PaperTickOutcome> => withPaperWriteLock(async () => {
    const account = await getPaperAccount(username, tick.timestamp);
    const ownMark = tick.markPrice ?? tick.price ?? null;
    const markPrices = {
        ...livePaperMarks(heldSymbols(account), symbol.trim().toUpperCase(), ownMark),
        ...(tick.markPrices ?? {}),
    };
    const outcome = applyTick(account, { ...tick, symbol, markPrices });
    const tellWatchers = (): void => {
        if (deps?.skipWatchBus) return;
        ingestPaperWatchTick({
            profile: username, account: outcome.account, symbol, markPrice: ownMark, nowMs: tick.timestamp,
            tickEvents: outcome.events,
            settlements: outcome.settlements,
        });
    };
    if (outcome.events.length === 0 && quietState(outcome.account) === quietState(account)) {
        tellWatchers();
        return outcome;
    }
    await enrichTickIndicators({
        outcome,
        timestamp: tick.timestamp,
        provider: deps?.indicatorProvider,
        liveCapture: deps?.captureLiveIndicators === true,
        ops: indicatorStore(username),
    });
    await persistPaperAccount(outcome.account, username);
    publishSettlements(outcome.settlements, username);
    tellWatchers();
    return outcome;
});

// ── reading the account ─────────────────────────────────────────────────────

/** Longest an account read waits for Binance to price a coin. */
const SNAPSHOT_MARK_WAIT_MS = 4_000;

/**
 * The account with every held coin priced: from the live stream, then from `markPrices`, then by asking Binance.
 * A coin nobody can price is listed in `unpricedSymbols`, because its profit then shows as zero and is unknown.
 */
export const paperAccountSnapshot = async (
    username?: string,
    markPrices: Prices = {},
    nowMs: number = Date.now(),
): Promise<PaperAccountView & { unpricedSymbols?: string[] }> => {
    let account = await getPaperAccount(username, nowMs);
    const positionSymbols = (): string[] => [...new Set(account.positions.map(p => p.symbol))];
    const held = positionSymbols();
    const marks: Record<string, number> = { ...markPrices, ...livePaperMarks(held, '', null) };
    const isUnpriced = (symbol: string): boolean => !finitePositive(marks[symbol]);
    const missing = held.filter(isUnpriced);
    if (missing.length > 0) {
        await Promise.all(missing.map(async symbol => {
            const info = await Promise.race([
                fetchMarkIndex(symbol).catch(() => null),
                new Promise<null>(done => { setTimeout(() => done(null), SNAPSHOT_MARK_WAIT_MS); }),
            ]);
            if (info?.available && info.markPrice > 0) marks[symbol] = info.markPrice;
        }));
        // A stop or target may have filled during that wait.
        account = await getPaperAccount(username, nowMs);
    }
    const unpricedSymbols = positionSymbols().filter(isUnpriced);
    return { ...paperAccountView(account, marks, nowMs), ...(unpricedSymbols.length > 0 ? { unpricedSymbols } : {}) };
};

// ── the trader's own changes ────────────────────────────────────────────────
// Keep both of these out of August's tools (see the top of the file).

export const updatePaperConfigForUser = async (
    patch: Partial<PaperAccountConfig>,
    username: string = activePaperUser(),
): Promise<PaperAccount> => withPaperWriteLock(async () => {
    const account = await getPaperAccount(username);
    const next: PaperAccount = { ...account, config: normalizePaperConfig({ ...account.config, ...patch }) };
    await persistPaperAccount(next, username);
    return next;
});

/** Starts over with the same limits. Finished trades are kept as past trades. */
export const resetPaperAccountForUser = async (
    username: string = activePaperUser(),
    nowMs: number = Date.now(),
): Promise<PaperAccount> => withPaperWriteLock(async () => {
    const existing = await getPaperAccount(username, nowMs);
    const pastTrades = archiveFinishedTrades(existing);
    const next: PaperAccount = {
        ...createPaperAccount(existing.config, nowMs),
        ...(pastTrades.length > 0 ? { pastTrades } : {}),
    };
    await persistPaperAccount(next, username);
    return next;
});

/** For tests. It can only empty an account: a way to set one here would be a way around the rule above. */
export const __paperBrokerTestHooks = {
    storeKey: paperStoreKey,
    clear: (username: string): Promise<void> => withPaperWriteLock(
        () => setPreference(paperStoreKey(username), JSON.stringify(createPaperAccount(null))),
    ),
};
