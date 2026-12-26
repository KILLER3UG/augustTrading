import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
    buildRealOrderDraftFromProposal,
    EXCHANGE_VENUES,
    realOrderReceiptToLoggedTrade,
    validateRealOrderDraft,
} from '../src/services/exchange/exchangeCore';
import type { ExchangeConnectionMeta, RealOrderReceipt } from '../src/types/exchange';
import type { TradeProposal } from '../src/services/trade/proposedTrade';
import { TradeOutcome } from '../src/types/enums';
import { RealExchangesSection } from '../src/components/settings/tabs/RealExchangesSection';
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
            riskPct: 2, // clamped to 1% = $100 risk -> $100 / $1000 stop = 0.1 BTC ($5000 notional) -> capped to $1000 notional = 0.02 BTC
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

        // Structural security invariant: NO desk tool or agent bridge file may
        // import ExchangeService or call exchange_execute_order / exchange_preview_order.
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
