import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EXCHANGE_VENUES } from '../src/services/exchange/exchangeVenues';
import { buildRealOrderDraftFromProposal, validateRealOrderDraft } from '../src/services/exchange/realOrderDraft';
import { realOrderReceiptToLoggedTrade } from '../src/services/exchange/realTradeLog';
import type { ExchangeConnectionMeta, RealOrderReceipt, StopLossStatus } from '../src/types/exchange';
import { LiveExecutionDrawer, type useLiveExchangeExecution } from '../src/components/trade/panels/TradeProposalLiveExecution';
import type { TradeProposal } from '../src/services/trade/proposedTrade';
import { TradeOutcome } from '../src/types/enums';
import { RealExchangesSection } from '../src/components/settings/tabs/RealExchangesSection';
import { ExchangeSyncNotes } from '../src/components/settings/tabs/realExchanges/AccountSnapshot';
import { RealExchangeForm } from '../src/components/settings/tabs/RealExchangeForm';
import { publishRealOrderTrade, registerRealOrderJournalSink } from '../src/services/exchange/ExchangeService';

const conn = (over: Partial<ExchangeConnectionMeta> = {}): ExchangeConnectionMeta => ({
    id: 'exch-bg-1',
    venue: 'bitget',
    mode: 'demo',
    label: 'Bitget Demo',
    apiKeyLast4: '5678',
    hasPassphrase: true,
    enabled: true,
    maxRiskPct: 1,
    maxLeverage: 10,
    maxNotionalUsd: 1_000,
    updatedAt: Date.UTC(2026, 11, 26),
    ...over,
});

const sampleProposal = (over: Partial<TradeProposal> = {}): TradeProposal => ({
    symbol: 'BTCUSDT',
    direction: 'Long',
    entry: 50_000,
    stopLoss: 49_000,
    takeProfits: [53_000, 51_500], // out-of-order: nearest is 51_500
    confidence: 'Medium',
    rationale: '4h shelf reclaim',
    skillSlug: 'shelf-reclaim',
    ...over,
});

describe('real exchange core — Bitget, Binance Futures, and OKX', () => {
    it('builds capped real-order drafts using nearest target and enforces all risk/geometry rails', () => {
        const c = conn({ maxLeverage: 5, maxNotionalUsd: 1_000, maxRiskPct: 1 });
        const draft = buildRealOrderDraftFromProposal({
            proposal: sampleProposal(),
            connection: c,
            equityUsd: 10_000,
            riskPct: 2, // Risk is limited to 1% = $100. $100 / $1000 stop = 0.1 BTC ($5000), then limited to $1000 = 0.02 BTC.
            leverage: 20, // clamped to 5x
            orderType: 'limit',
        });
        assert.equal(draft.leverage, 5);
        assert.equal(draft.quantity, 0.02);
        assert.equal(draft.price, 50_000);
        assert.equal(draft.takeProfit, 51_500, 'must pick nearest target');
        assert.equal(validateRealOrderDraft(draft, c).ok, true);

        // Excess notional refused
        assert.equal(validateRealOrderDraft({ ...draft, quantity: 0.1 }, c).ok, false);
        // Excess leverage, NaN, and fractional leverage refused
        assert.equal(validateRealOrderDraft({ ...draft, leverage: 8 }, c).ok, false);
        assert.equal(validateRealOrderDraft({ ...draft, leverage: Number.NaN }, c).ok, false);
        assert.equal(validateRealOrderDraft({ ...draft, leverage: 2.5 }, c).ok, false);
        // Inverted SL refused
        assert.equal(validateRealOrderDraft({ ...draft, stopLoss: 50_500 }, c).ok, false);
        // Inverted TP refused
        assert.equal(validateRealOrderDraft({ ...draft, takeProfit: 49_500 }, c).ok, false);
        // Disabled connection refused
        assert.equal(validateRealOrderDraft(draft, conn({ enabled: false })).ok, false);
        // Reduce-only close bypasses notional entry cap, leverage cap, & bracket side checks
        assert.equal(
            validateRealOrderDraft({ ...draft, quantity: 0.5, leverage: 20, reduceOnly: true, stopLoss: undefined, takeProfit: undefined }, c).ok,
            true,
        );
        // Unset / zero manual equity must NOT fabricate a $50 fallback order size
        const zeroEqDraft = buildRealOrderDraftFromProposal({
            proposal: sampleProposal(),
            connection: c,
            equityUsd: 0,
            riskPct: 1,
            leverage: 5,
            orderType: 'market',
            referencePrice: 50_000,
        });
        assert.equal(zeroEqDraft.quantity, 0);
        assert.equal(validateRealOrderDraft(zeroEqDraft, c).ok, false);
    });

    it('logs live orders as simulated=false and demo orders as simulated=true with planned R:R', () => {
        const draft = buildRealOrderDraftFromProposal({
            proposal: sampleProposal(),
            connection: conn({ venue: 'binance', mode: 'live' }),
            equityUsd: 5_000,
            riskPct: 1,
            leverage: 5,
            orderType: 'market',
            referencePrice: 50_000,
        });
        const liveReceipt: RealOrderReceipt = {
            ok: true,
            connectionId: 'exch-bn-live',
            venue: 'binance',
            mode: 'live',
            symbol: 'BTCUSDT',
            side: 'buy',
            orderType: 'market',
            orderId: '998877',
            status: 'submitted',
            quantity: draft.quantity,
            price: 50_000,
            warnings: [],
            executedAt: Date.UTC(2026, 11, 26, 4, 0, 0),
        };
        const liveTrade = realOrderReceiptToLoggedTrade(liveReceipt, draft, {
            strategy: 'shelf-reclaim',
            thesis: '4h shelf reclaim',
        });
        assert.equal(liveTrade.simulated, false);
        assert.equal(liveTrade.venue, 'binance:live');
        assert.equal(liveTrade.outcome, TradeOutcome.PENDING);
        assert.equal(liveTrade.analysis.rrRatio, 1.5);
        assert.equal(liveTrade.analysis.strategy, 'shelf-reclaim');

        const demoTrade = realOrderReceiptToLoggedTrade({ ...liveReceipt, mode: 'demo', venue: 'okx' }, draft);
        assert.equal(demoTrade.simulated, true);
        assert.equal(demoTrade.venue, 'okx:demo');

        // Journal sink wiring delivers confirmed real trades to Trade Log subscribers
        const received: string[] = [];
        const unreg = registerRealOrderJournalSink(t => received.push(t.id));
        publishRealOrderTrade(liveTrade);
        unreg();
        publishRealOrderTrade(demoTrade);
        assert.deepEqual(received, [liveTrade.id]);
    });

    it('refuses a Binance entry with no stop-loss, and still allows a close', () => {
        const c = conn({ venue: 'binance' });
        const draft = { connectionId: c.id, symbol: 'BTCUSDT', side: 'buy', orderType: 'limit', quantity: 0.01, price: 50_000, leverage: 5 } as const;
        const res = validateRealOrderDraft(draft, c);
        assert.equal(res.ok, false);
        assert.match(res.ok ? '' : res.reason, /needs a stop-loss/);
        assert.equal(validateRealOrderDraft({ ...draft, stopLoss: 49_000 }, c).ok, true);
        assert.equal(validateRealOrderDraft({ ...draft, reduceOnly: true }, c).ok, true);
    });

    it('says on the receipt whether the stop-loss is really there', () => {
        const render = (stopLossStatus?: StopLossStatus): string => {
            const receipt: RealOrderReceipt = {
                ok: true, connectionId: 'b', venue: 'binance', mode: 'demo', symbol: 'BTCUSDT', side: 'buy',
                orderType: 'limit', orderId: '1', status: 'new', quantity: 0.01, warnings: [], executedAt: 0, stopLossStatus,
            };
            const live = { drawerOpen: false, receipt } as unknown as ReturnType<typeof useLiveExchangeExecution>;
            return renderToStaticMarkup(React.createElement(LiveExecutionDrawer, { live }));
        };
        assert.match(render('confirmed'), /role="status"[^>]*>Stop-loss is live/);
        assert.match(render('unconfirmed'), /role="alert"[^>]*>Stop-loss not confirmed/);
        assert.match(render('missing'), /role="alert"[^>]*>No stop-loss on this position/);
        assert.doesNotMatch(render(), /proposal-live-stop-status/);
    });

    it('shows what a sync removed, and says in Settings that a sync removes leftovers', () => {
        const render = (notes?: string[]): string => renderToStaticMarkup(React.createElement(ExchangeSyncNotes, { notes }));
        assert.match(render(['BTCUSDT: removed 2 stop or target orders left from a closed trade.']), /exchange-sync-notes[^]*removed 2 stop or target orders/);
        assert.equal(render([]), '');
        assert.equal(render(), '');
        assert.match(renderToStaticMarkup(React.createElement(RealExchangesSection)), /sync also removes stops and targets August left behind/);
    });

    it('exposes Bitget, Binance Futures, and OKX venue metadata accurately', () => {
        assert.equal(EXCHANGE_VENUES.bitget.requiresPassphrase, true);
        assert.equal(EXCHANGE_VENUES.binance.requiresPassphrase, false);
        assert.equal(EXCHANGE_VENUES.okx.requiresPassphrase, true);
        assert.ok(EXCHANGE_VENUES.bitget.minApiBalanceNote.includes('$0'));
        assert.ok(EXCHANGE_VENUES.binance.minApiBalanceNote.includes('$0'));
        assert.ok(EXCHANGE_VENUES.okx.minApiBalanceNote.includes('$100'));
    });

    it('renders RealExchangesSection cleanly with safety notice and zero agent execution paths', () => {
        const html = renderToStaticMarkup(React.createElement(RealExchangesSection));
        const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        assert.ok(text.includes('Bitget'), text);
        assert.ok(text.includes('Binance Futures'), text);
        assert.ok(text.includes('OKX'), text);
        assert.ok(text.includes('never enable Withdrawals'), text);

        // RealExchangeForm must render a real native submit button so the form is never inert
        const formHtml = renderToStaticMarkup(
            React.createElement(RealExchangeForm, { onSaved: () => {}, onError: () => {} }),
        );
        assert.ok(
            /<button[^>]*type="submit"[^>]*data-testid="exchange-save-btn"|<button[^>]*data-testid="exchange-save-btn"[^>]*type="submit"/.test(formHtml),
            `Expected real type="submit" button in RealExchangeForm, got: ${formHtml}`,
        );

        // No desk tool and no agent file may import ExchangeService or call exchange_execute_order or
        // exchange_preview_order.
        const root = path.resolve(process.cwd(), 'src');
        const scanDirs = [
            path.join(root, 'services', 'analysis', 'deskTools'),
            path.join(root, 'services', 'infrastructure'),
        ];
        const walk = (dir: string): string[] => {
            if (!fs.existsSync(dir)) return [];
            const out: string[] = [];
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, ent.name);
                if (ent.isDirectory()) out.push(...walk(full));
                else if (/\.(ts|tsx)$/.test(ent.name)) out.push(full);
            }
            return out;
        };
        const deskFiles = walk(scanDirs[0]);
        const bridgeFiles = walk(scanDirs[1]).filter(f => /agentBridge/i.test(path.basename(f)));
        for (const file of [...deskFiles, ...bridgeFiles]) {
            const src = fs.readFileSync(file, 'utf8');
            assert.equal(
                /ExchangeService|exchange_execute_order|exchange_preview_order|exchange_save_connection/.test(src),
                false,
                `SECURITY VIOLATION: ${file} references real-exchange execution!`,
            );
        }
    });
});
