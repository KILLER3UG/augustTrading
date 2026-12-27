/**
 * Watches every plan without a result and detects when its stop or target is hit. It reads past candles, so it also finds
 * what happened while the app was closed.
 *
 * A result is only announced here. The trader, or the settlement setting, decides whether it is logged, and then
 * `markProcessed` makes sure it is never detected again.
 */

import { Capacitor } from '@capacitor/core';
import type { TradeAnalysis } from '../../types';
import { getActiveUsername } from '../../utils/activeUser';
import { LEGACY_LEVERAGE } from '../../utils/conversationUtils';
import { devLog } from '../../utils/devLog';
import { extractSymbolFromAnalysis, verifyHistoricalOutcome } from './AutoCaptureService';
import { HandledPlans } from './autopilotHandled';
import { isPlanExpired, resolutionFor, type AutopilotPlan, type AutopilotResolution } from './autopilotResolution';
import { PriceAlertService } from './PriceAlertService';

const CHECK_INTERVAL_MS = 20_000;
/** A plan is given up after this long, so one that never ends is not checked forever. */
const MAX_WATCH_MS = 7 * 24 * 60 * 60 * 1000;

interface Registration extends AutopilotPlan {
    messageId: string;
    registeredAt: string;
    lastTickPrice?: number;
    /** Stops the live prices this plan asked for. Without them a coin that nothing else watches gets no prices. */
    releasePrices?: () => void;
}

type Listener = (messageId: string, resolution: AutopilotResolution) => void;
type TickListener = (messageId: string, price: number, previousPrice?: number) => void;

const followPrices = (analysis: TradeAnalysis): (() => void) | undefined => {
    const symbol = extractSymbolFromAnalysis(analysis);
    return symbol ? PriceAlertService.acquireSymbol(symbol) : undefined;
};

const callAll = <A extends unknown[]>(listeners: Set<(...args: A) => void>, what: string, ...args: A): void => {
    listeners.forEach(cb => {
        try {
            cb(...args);
        } catch (err) {
            console.warn(`[OutcomeAutopilot] ${what} error:`, err);
        }
    });
};

class OutcomeAutopilotServiceClass {
    private registrations = new Map<string, Registration>();
    /** Plans that arrived before `init` finished. Checking them earlier could announce an old result again. */
    private pendingRegisters: Array<AutopilotPlan & { messageId: string }> = [];
    private resolutions = new Map<string, AutopilotResolution>();
    private handled = new HandledPlans();
    private listeners = new Set<Listener>();
    private tickListeners = new Set<TickListener>();
    private timer: ReturnType<typeof setInterval> | null = null;
    private checkPromise: Promise<void> | null = null;
    private initialized = false;
    private loadedUser: string | null = null;
    /** Goes up with every `init` and `reset`, so a slow load for the last profile knows that it is too late. */
    private generation = 0;

    /** Loads a profile. Calling it again for the same one does nothing. */
    async init(username?: string): Promise<void> {
        const user = username ?? getActiveUsername();
        if (this.initialized && this.loadedUser === user) return;
        const generation = ++this.generation;
        const isCurrent = (): boolean => generation === this.generation;
        this.clearSession();
        this.loadedUser = user;
        try {
            if (!(await this.handled.load(user, isCurrent))) return;
            this.initialized = true;
            for (const { messageId, analysis, leverage } of this.pendingRegisters.splice(0)) {
                this.register(messageId, analysis, leverage);
            }
        } catch (err) {
            console.warn('[OutcomeAutopilot] Failed to load state:', err);
            if (!isCurrent()) return;
        }
        this.watchAppState();
        devLog(`[OutcomeAutopilot] Initialized for ${user}`);
    }

    /** Stops watching and deletes the profile's saved lists. Used when the trader leaves a profile. */
    reset(): void {
        this.generation++;
        this.clearSession();
        this.stopLoop();
        if (this.loadedUser) this.handled.forget(this.loadedUser);
        this.loadedUser = null;
        this.initialized = false;
    }

    /** Starts watching a plan. For one that is already watched it takes over the new plan and leverage. */
    register(messageId: string, analysis: TradeAnalysis, leverage: number): void {
        if (!this.initialized) {
            this.pendingRegisters.push({ messageId, analysis, leverage });
            return;
        }
        if (this.handled.has(messageId, 'processed', 'dismissed', 'shadowNotified')) return;
        const plan: AutopilotPlan = { analysis, leverage: leverage || LEGACY_LEVERAGE };
        const existing = this.registrations.get(messageId);
        if (existing) {
            this.updateRegistration(existing, plan);
        } else {
            if (analysis.confidence === 'Avoid') return;
            if (analysis.direction !== 'Long' && analysis.direction !== 'Short') return;
            this.registrations.set(messageId, {
                ...plan,
                messageId,
                registeredAt: new Date().toISOString(),
                releasePrices: followPrices(analysis),
            });
        }
        this.ensureLoop();
        void this.runChecks();
    }

    private updateRegistration(registration: Registration, plan: AutopilotPlan): void {
        const isSameCoin = extractSymbolFromAnalysis(registration.analysis) === extractSymbolFromAnalysis(plan.analysis);
        Object.assign(registration, plan);
        if (isSameCoin) return;
        registration.releasePrices?.();
        registration.releasePrices = followPrices(plan.analysis);
    }

    /** Stops watching a plan that was logged, deleted or given a result by hand. */
    unregister(messageId: string): void {
        const registration = this.registrations.get(messageId);
        registration?.releasePrices?.();
        this.registrations.delete(messageId);
        if (this.registrations.size === 0) this.stopLoop();
    }

    /** The trader closed the banner. */
    dismiss(messageId: string): void {
        this.handled.add(messageId, 'dismissed');
        this.resolutions.delete(messageId);
        this.unregister(messageId);
        this.save();
    }

    /** The result was logged. */
    markProcessed(messageId: string): void {
        this.handled.add(messageId, 'processed');
        this.resolutions.delete(messageId);
        this.unregister(messageId);
        this.save();
    }

    /**
     * The result was shown in shadow mode, where nothing is logged. Returns false when it had been shown before. The
     * result itself stays available until the app closes.
     */
    markShadowNotified(messageId: string): boolean {
        if (this.handled.has(messageId, 'shadowNotified')) return false;
        this.handled.add(messageId, 'shadowNotified');
        if (!this.initialized) this.handled.keepThroughLoad(messageId);
        this.unregister(messageId);
        this.save();
        return true;
    }

    getResolution(messageId: string): AutopilotResolution | undefined {
        return this.handled.has(messageId, 'processed', 'dismissed') ? undefined : this.resolutions.get(messageId);
    }

    /** Called with every detected result. */
    subscribe(cb: Listener): () => void {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
    }

    /** Called with the live price of every watched plan, at each check. */
    subscribeTicks(cb: TickListener): () => void {
        this.tickListeners.add(cb);
        return () => this.tickListeners.delete(cb);
    }

    async checkNow(): Promise<void> {
        await this.runChecks();
    }

    private clearSession(): void {
        for (const registration of this.registrations.values()) registration.releasePrices?.();
        this.registrations.clear();
        this.resolutions.clear();
        this.handled.clear();
    }

    private save(): void {
        const user = this.loadedUser ?? getActiveUsername();
        if (user) void this.handled.save(user);
    }

    private ensureLoop(): void {
        if (this.timer || this.registrations.size === 0) return;
        this.timer = setInterval(() => void this.runChecks(), CHECK_INTERVAL_MS);
    }

    private stopLoop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    /** On a phone, checking stops while the app is in the background and catches up when it returns. */
    private watchAppState(): void {
        try {
            if (!Capacitor.isNativePlatform()) return;
            void import('@capacitor/app').then(({ App }) => App.addListener('appStateChange', ({ isActive }) => {
                if (!isActive) return this.stopLoop();
                this.ensureLoop();
                void this.runChecks();
            }));
        } catch (err) {
            console.warn('[OutcomeAutopilot] Native lifecycle not registered:', err);
        }
    }

    /** Checks every plan, one after another. A call during a running check waits for that one. */
    private runChecks(): Promise<void> {
        if (this.registrations.size === 0 && !this.checkPromise) return Promise.resolve();
        this.checkPromise ??= this.checkAll().finally(() => { this.checkPromise = null; });
        return this.checkPromise;
    }

    private async checkAll(): Promise<void> {
        for (const messageId of [...this.registrations.keys()]) {
            const registration = this.registrations.get(messageId);
            if (!registration) continue;
            try {
                await this.check(registration);
            } catch (err) {
                console.warn(`[OutcomeAutopilot] Verification failed for ${messageId}:`, err);
            }
        }
    }

    private async check(registration: Registration): Promise<void> {
        const { messageId, analysis, registeredAt } = registration;
        const symbol = extractSymbolFromAnalysis(analysis);
        if (!symbol) return this.unregister(messageId);

        const result = await verifyHistoricalOutcome(
            analysis, symbol, analysis.createdAt || registeredAt, undefined, { excludeFormingCandle: false },
        );
        const isTooOld = Date.now() - new Date(registeredAt).getTime() > MAX_WATCH_MS;
        if (!result.verified && result.outcome === 'INSUFFICIENT_DATA') {
            if (isTooOld || isPlanExpired(analysis)) this.giveUp(messageId, 'there were no candles to check');
            return;
        }
        this.announcePrice(registration, symbol);
        // The plan may have been replaced during the check. The result belongs to the one that was checked.
        const resolution = resolutionFor({ ...registration, analysis }, result);
        if (resolution) this.resolve(messageId, resolution);
        else if (isTooOld) this.giveUp(messageId, 'it had no result after 7 days');
    }

    private giveUp(messageId: string, reason: string): void {
        this.unregister(messageId);
        console.warn(`[OutcomeAutopilot] ${messageId} is no longer watched: ${reason}.`);
    }

    private announcePrice(registration: Registration, symbol: string): void {
        const price = PriceAlertService.getCurrentPrice(symbol);
        if (!price || this.tickListeners.size === 0) return;
        const previous = registration.lastTickPrice;
        registration.lastTickPrice = price;
        callAll(this.tickListeners, 'Tick listener', registration.messageId, price, previous);
    }

    private resolve(messageId: string, resolution: AutopilotResolution): void {
        this.resolutions.set(messageId, resolution);
        this.unregister(messageId);
        devLog(`[OutcomeAutopilot] ${messageId} → ${resolution.outcome}: ${resolution.detail}`);
        callAll(this.listeners, 'Listener', messageId, resolution);
    }
}

export const OutcomeAutopilotService = new OutcomeAutopilotServiceClass();
