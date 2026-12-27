/**
 * Live prices from Binance for everyone who needs them: by WebSocket, and by a request for all coins at once when that
 * is down. It runs only while someone holds it or follows a coin. On phones it stops in the background.
 */

import { Capacitor } from '@capacitor/core';
import { BINANCE_SPOT_REST_BASES, BINANCE_SPOT_WS } from '../../config/exchangeEndpoints';
import { devLog } from '../../utils/devLog';

class PriceAlertServiceClass {
    private ws: WebSocket | null = null;
    private prices: Map<string, number> = new Map();
    private pollingInterval: ReturnType<typeof setInterval> | null = null;
    private wsReconnectAttempts = 0;
    /** The last price per coin; an unchanged one isn't passed on. */
    private lastTickPrices = new Map<string, number>();
    // Kept so that it can be stopped. Otherwise the connection would open again in the background.
    private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private maxReconnectAttempts = 5;
    private isPaused = false; // true when app is backgrounded
    private nativeListenersRegistered = false;
    /** The coins in the open connection. They are fixed when it opens, so a new coin needs a new connection. */
    private streamSymbols = new Set<string>();
    // Consumers can hook the same real-time price feed instead of opening
    // their own socket/poll loop.
    private priceSubscribers: Set<(symbol: string, price: number) => void> = new Set();
    // How many callers need the feed without following a coin.
    private externalMonitorHolders = 0;
    // How many callers follow each coin.
    private trackedSymbols: Map<string, number> = new Map();

    constructor() {
        // On phones: stop in the background, start again after.
        this.registerNativeLifecycle();
    }

    /**
     * Register Capacitor App pause/resume listeners (native only).
     * No-op on web.
     */
    private async registerNativeLifecycle(): Promise<void> {
        if (this.nativeListenersRegistered) return;
        try {
            if (!Capacitor.isNativePlatform()) return;
            const { App } = await import('@capacitor/app');
            App.addListener('appStateChange', ({ isActive }) => {
                if (isActive) {
                    this.resume();
                } else {
                    this.pause();
                }
            });
            this.nativeListenersRegistered = true;
        } catch (err) {
            console.warn('[PriceAlertService] Native lifecycle not registered:', err);
        }
    }

    /**
     * Pause all monitoring (called on app background).
     */
    pause(): void {
        if (this.isPaused) return;
        this.isPaused = true;
        devLog('[PriceAlertService] Paused (backgrounded)');
        // Close the WebSocket — it would be throttled by the WebView anyway.
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        if (this.pollingInterval) {
            clearInterval(this.pollingInterval);
            this.pollingInterval = null;
        }
        if (this.wsReconnectTimer) {
            clearTimeout(this.wsReconnectTimer);
            this.wsReconnectTimer = null;
        }
    }

    /**
     * Resume monitoring (called on app foreground).
     */
    resume(): void {
        if (!this.isPaused) return;
        this.isPaused = false;
        devLog('[PriceAlertService] Resumed (foregrounded)');
        if (this.externalMonitorHolders > 0 || this.trackedSymbols.size > 0) {
            this.ensureMonitoring();
        }
    }

    /** Prepares the service for a profile. `username` isn't used; the profile loader passes it. */
    async init(username?: string): Promise<void> {
        void username;
        await this.registerNativeLifecycle();
    }

    /** For a change of profile: stop, and forget the coins of the old one. */
    reset(): void {
        this.trackedSymbols.clear();
        this.stopMonitoring();
    }

    /**
     * Calls back with every price of the followed coins. Returns the function to stop. Following no coin yourself? Then
     * also call acquireMonitor().
     */
    subscribePrices(callback: (symbol: string, price: number) => void): () => void {
        this.priceSubscribers.add(callback);
        return () => this.priceSubscribers.delete(callback);
    }

    /** Keeps the feed running without a coin of one's own. Returns the function to let go. */
    acquireMonitor(): () => void {
        this.externalMonitorHolders++;
        this.ensureMonitoring();
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.externalMonitorHolders = Math.max(0, this.externalMonitorHolders - 1);
            this.maybeStopMonitoring();
        };
    }

    /**
     * Stop monitoring only when no external holders or tracked symbols need it.
     */
    private maybeStopMonitoring(): void {
        if (this.externalMonitorHolders === 0 && this.trackedSymbols.size === 0) {
            this.stopMonitoring();
        }
    }

    /**
     * Get current price for a symbol
     */
    getCurrentPrice(symbol: string): number | undefined {
        return this.prices.get(symbol);
    }

    /** Follows a coin. Several callers can follow the same one. The first starts the feed. */
    trackSymbol(symbol: string): boolean {
        const normalized = this.normalizeSymbol(symbol);
        if (!normalized) return false;
        const count = this.trackedSymbols.get(normalized) ?? 0;
        this.trackedSymbols.set(normalized, count + 1);
        if (count > 0) return false;
        this.ensureMonitoring();
        return true;
    }

    /** Lets go of a coin. It leaves the feed when nobody follows it any more. */
    untrackSymbol(symbol: string): boolean {
        const normalized = this.normalizeSymbol(symbol);
        const count = this.trackedSymbols.get(normalized) ?? 0;
        if (count <= 0) return false;
        if (count > 1) {
            this.trackedSymbols.set(normalized, count - 1);
            return false;
        }
        this.trackedSymbols.delete(normalized);
        this.maybeStopMonitoring();
        return true;
    }

    /** Follows a coin and returns the function to let go. Without this, no price of that coin arrives. */
    acquireSymbol(symbol: string): () => void {
        this.trackSymbol(symbol);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.untrackSymbol(symbol);
        };
    }

    /**
     * Start monitoring prices via WebSocket
     */
    private ensureMonitoring(): void {
        if (this.externalMonitorHolders === 0 && this.trackedSymbols.size === 0) return;
        // Don't start monitoring while backgrounded — resume() will
        // call this again on foreground.
        if (this.isPaused) return;

        // Use polling for Capacitor/mobile compatibility
        if (!this.pollingInterval) {
            this.startPolling();
        }

        // Also try WebSocket for faster updates
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            this.connectWebSocket();
            return;
        }

        // Open, but a new coin may be missing from it; then it is opened again. A coin too many does no harm and is
        // left.
        const needed = this.neededStreamSymbols();
        for (const symbol of needed) {
            if (!this.streamSymbols.has(symbol)) {
                devLog('[PriceAlertService] Tracked set changed while OPEN — rebuilding combined stream');
                this.closeSocketQuietly();
                this.connectWebSocket();
                break;
            }
        }
    }

    /** Every symbol that must be in the live feed, lower cased for the
     *  Binance stream URL. */
    private neededStreamSymbols(): Set<string> {
        return new Set([
            ...Array.from(this.trackedSymbols.keys()).map(s => s.toLowerCase()),
        ]);
    }

    /** True when the open connection has every coin that is needed. */
    private streamIsCurrent(): boolean {
        for (const symbol of this.neededStreamSymbols()) {
            if (!this.streamSymbols.has(symbol)) return false;
        }
        return true;
    }

    /**
     * Takes the handlers off the old connection first. Its late close event could otherwise replace the new, healthy
     * one.
     */
    private closeSocketQuietly(): void {
        const ws = this.ws;
        this.ws = null;
        this.streamSymbols = new Set();
        if (!ws) return;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
            ws.close();
        } catch { /* already closing/closed */ }
    }

    /**
     * Connect to Binance WebSocket
     */
    private connectWebSocket(): void {
        try {
            const symbols = [...this.neededStreamSymbols()];
            if (symbols.length === 0) return;

            this.closeSocketQuietly();

            const streams = symbols.map(s => `${s}@ticker`).join('/');
            const url = `${BINANCE_SPOT_WS}/stream?streams=${streams}`;

            this.ws = new WebSocket(url);
            this.streamSymbols = new Set(symbols);

            this.ws.onopen = () => {
                devLog('[PriceAlertService] WebSocket connected');
                this.wsReconnectAttempts = 0;
            };

            this.ws.onmessage = (event) => {
                try {
                    const data = JSON.parse(event.data);
                    if (data.data && data.data.s && data.data.c) {
                        const symbol = data.data.s; // e.g., BTCUSDT
                        const price = parseFloat(data.data.c); // Current price
                        this.acceptTick(symbol, price);
                    }
                } catch (e) {
                    console.error('[PriceAlertService] WebSocket message error:', e);
                }
            };

            this.ws.onerror = (error) => {
                console.error('[PriceAlertService] WebSocket error:', error);
            };

            this.ws.onclose = () => {
                devLog('[PriceAlertService] WebSocket closed');
                // Not in the background. The close event arrives after pause() and would open the connection again.
                if (this.isPaused) return;
                // A caller without a coin of its own counts too, or its feed would never come back.
                const needsFeed = this.externalMonitorHolders > 0
                    || this.trackedSymbols.size > 0;
                if (needsFeed && this.wsReconnectAttempts < this.maxReconnectAttempts) {
                    this.wsReconnectAttempts++;
                    this.wsReconnectTimer = setTimeout(() => {
                        this.wsReconnectTimer = null;
                        this.connectWebSocket();
                    }, 5000 * this.wsReconnectAttempts);
                }
            };
        } catch (error) {
            console.error('[PriceAlertService] Failed to connect WebSocket:', error);
        }
    }

    /** A price from either source. The same price twice is passed on once. */
    private acceptTick(symbol: string, price: number): void {
        if (!Number.isFinite(price) || price <= 0) return;
        if (this.lastTickPrices.get(symbol) === price) return;
        this.lastTickPrices.set(symbol, price);
        this.prices.set(symbol, price);
        this.emitPriceTick(symbol, price);
    }

    /** Asks for all prices in one request, every 10 seconds, but only while the WebSocket is down or incomplete. */
    private startPolling(): void {
        // One request at a time. A slow one could otherwise overwrite a newer price.
        let inFlight = false;
        this.pollingInterval = setInterval(async () => {
            if (inFlight) return;
            if (this.isPaused) return;
            // The WebSocket is enough only if it has every coin.
            if (this.ws && this.ws.readyState === WebSocket.OPEN && this.streamIsCurrent()) return;
            const symbols = [...new Set([
                ...Array.from(this.trackedSymbols.keys()),
            ])];
            if (symbols.length === 0) return;

            inFlight = true;
            try {
                const query = symbols.map(s => `"${s}"`).join(',');
                // Timed below the 10s cadence so a stalled exchange cannot
                // outlive the tick that is waiting on it.
                const response = await fetch(`${BINANCE_SPOT_REST_BASES[0]}/api/v3/ticker/price?symbols=[${query}]`, {
                    signal: AbortSignal.timeout(9000),
                });
                if (!response.ok) return;
                const data = await response.json();
                const rows = Array.isArray(data) ? data : [data];
                for (const row of rows) {
                    const symbol = typeof row?.symbol === 'string' ? row.symbol : null;
                    const price = typeof row?.price === 'string' ? parseFloat(row.price) : NaN;
                    if (symbol && Number.isFinite(price)) this.acceptTick(symbol, price);
                }
            } catch (e) {
                console.error(`[PriceAlertService] Batched poll error (${symbols.length} symbols):`, e);
            } finally {
                inFlight = false;
            }
        }, 10000); // Poll every 10 seconds
    }

    /**
     * Stop all monitoring
     */
    private stopMonitoring(): void {
        this.closeSocketQuietly();
        if (this.pollingInterval) {
            clearInterval(this.pollingInterval);
            this.pollingInterval = null;
        }
        if (this.wsReconnectTimer) {
            clearTimeout(this.wsReconnectTimer);
            this.wsReconnectTimer = null;
        }
        this.wsReconnectAttempts = 0;
        // So that the first price after a restart is passed on, even if it is unchanged.
        this.lastTickPrices.clear();
    }

    /**
     * Notify external price-feed subscribers of a fresh tick.
     */
    private emitPriceTick(symbol: string, price: number): void {
        this.priceSubscribers.forEach(callback => {
            try {
                callback(symbol, price);
            } catch (e) {
                console.error('[PriceAlertService] Price subscriber error:', e);
            }
        });
    }

    /**
     * Normalize coin symbol to Binance format
     */
    normalizeSymbol(coinName: string): string {
        const cleaned = coinName.replace(/[^A-Z0-9]/gi, '').toUpperCase();
        return cleaned.includes('USDT') ? cleaned : `${cleaned}USDT`;
    }
}

// Singleton export
export const PriceAlertService = new PriceAlertServiceClass();
