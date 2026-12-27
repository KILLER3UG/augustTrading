/**
 * RealExchangeForm — add-connection form for Bitget, Binance Futures, and OKX.
 * Credentials are sent directly to the Rust DPAPI vault and cleared from state
 * immediately on save.
 */

import React, { useState } from 'react';
import type {
    ExchangeConnectionMeta,
    ExchangeMode,
    ExchangeVenue,
} from '../../../types/exchange';
import { EXCHANGE_VENUES, EXCHANGE_VENUE_LIST } from '../../../services/exchange/exchangeVenues';
import { saveExchangeConnection } from '../../../services/exchange/ExchangeService';

export interface RealExchangeFormProps {
    onSaved: (saved: ExchangeConnectionMeta) => void;
    onError: (message: string) => void;
}

export const RealExchangeForm: React.FC<RealExchangeFormProps> = ({ onSaved, onError }) => {
    const [venue, setVenue] = useState<ExchangeVenue>('bitget');
    const [mode, setMode] = useState<ExchangeMode>('demo');
    const [label, setLabel] = useState('');
    const [apiKey, setApiKey] = useState('');
    const [apiSecret, setApiSecret] = useState('');
    const [passphrase, setPassphrase] = useState('');
    const [maxRiskPctText, setMaxRiskPctText] = useState('1');
    const [maxLeverageText, setMaxLeverageText] = useState('5');
    const [maxNotionalUsdText, setMaxNotionalUsdText] = useState('500');
    const [saving, setSaving] = useState(false);

    const venueInfo = EXCHANGE_VENUES[venue];

    const handleVenueChange = (next: ExchangeVenue): void => {
        setVenue(next);
        if (!EXCHANGE_VENUES[next].requiresPassphrase) {
            setPassphrase('');
        }
    };

    const handleSubmit = async (e: React.FormEvent): Promise<void> => {
        e.preventDefault();
        const maxRiskPct = Number(maxRiskPctText);
        const maxLeverage = Number(maxLeverageText);
        const maxNotionalUsd = Number(maxNotionalUsdText);
        if (!Number.isFinite(maxRiskPct) || maxRiskPct < 0.1 || maxRiskPct > 10) {
            onError('Max risk % must be between 0.1 and 10.');
            return;
        }
        if (!Number.isInteger(maxLeverage) || maxLeverage < 1 || maxLeverage > 50) {
            onError('Max leverage must be a whole number between 1 and 50.');
            return;
        }
        if (!Number.isFinite(maxNotionalUsd) || maxNotionalUsd < 5 || maxNotionalUsd > 250_000) {
            onError('Max notional ($) must be between 5 and 250,000.');
            return;
        }
        setSaving(true);
        try {
            const saved = await saveExchangeConnection({
                venue,
                mode,
                label: label.trim() || undefined,
                apiKey: apiKey.trim(),
                apiSecret: apiSecret.trim(),
                passphrase: venueInfo.requiresPassphrase ? passphrase.trim() : undefined,
                enabled: true,
                maxRiskPct,
                maxLeverage,
                maxNotionalUsd,
            });
            setApiKey('');
            setApiSecret('');
            setPassphrase('');
            setLabel('');
            onSaved(saved);
        } catch (err) {
            onError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    return (
        <form onSubmit={handleSubmit} className="space-y-3 rounded-bubble border border-hairline bg-surface-page p-4" data-testid="exchange-add-form">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                    <span className="text-ui-2xs text-zinc-500">Exchange</span>
                    <select
                        value={venue}
                        onChange={e => handleVenueChange(e.target.value as ExchangeVenue)}
                        aria-label="Exchange venue"
                        className="w-full rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 text-ui-sm text-zinc-100"
                    >
                        {EXCHANGE_VENUE_LIST.map(v => (
                            <option key={v} value={v}>{EXCHANGE_VENUES[v].name}</option>
                        ))}
                    </select>
                </label>
                <label className="block space-y-1">
                    <span className="text-ui-2xs text-zinc-500">Environment (start with Demo)</span>
                    <select
                        value={mode}
                        onChange={e => setMode(e.target.value as ExchangeMode)}
                        aria-label="Exchange environment"
                        className="w-full rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 text-ui-sm text-zinc-100"
                    >
                        <option value="demo">Demo / Testnet (virtual funds)</option>
                        <option value="live">Live (real funds)</option>
                    </select>
                </label>
            </div>

            <p className="text-ui-2xs text-zinc-500">
                {venueInfo.minApiBalanceNote}. {mode === 'demo' ? venueInfo.demoNote : `Connects directly to ${venueInfo.liveHost}.`}
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                    <span className="text-ui-2xs text-zinc-500">Label (optional)</span>
                    <input
                        type="text"
                        value={label}
                        onChange={e => setLabel(e.target.value)}
                        placeholder={`${venueInfo.shortName} ${mode === 'demo' ? 'Demo' : 'Live'}`}
                        className="w-full rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 text-ui-sm text-zinc-100"
                    />
                </label>
                <label className="block space-y-1">
                    <span className="text-ui-2xs text-zinc-500">API key</span>
                    <input
                        type="text"
                        required
                        value={apiKey}
                        onChange={e => setApiKey(e.target.value)}
                        placeholder="Read + Trade key only"
                        className="w-full rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 font-figure text-ui-sm text-zinc-100"
                    />
                </label>
                <label className="block space-y-1">
                    <span className="text-ui-2xs text-zinc-500">API secret</span>
                    <input
                        type="password"
                        required
                        value={apiSecret}
                        onChange={e => setApiSecret(e.target.value)}
                        placeholder="Encrypted via DPAPI"
                        className="w-full rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 font-figure text-ui-sm text-zinc-100"
                    />
                </label>
                {venueInfo.requiresPassphrase && (
                    <label className="block space-y-1">
                        <span className="text-ui-2xs text-zinc-500">API passphrase</span>
                        <input
                            type="password"
                            required
                            value={passphrase}
                            onChange={e => setPassphrase(e.target.value)}
                            placeholder={`Required by ${venueInfo.shortName}`}
                            className="w-full rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 font-figure text-ui-sm text-zinc-100"
                        />
                    </label>
                )}
            </div>

            <div className="grid grid-cols-3 gap-3 font-figure">
                <label className="block space-y-1">
                    <span className="text-ui-2xs text-zinc-500">Max risk %</span>
                    <input
                        type="number"
                        min={0.1}
                        max={10}
                        step={0.1}
                        required
                        value={maxRiskPctText}
                        onChange={e => setMaxRiskPctText(e.target.value)}
                        className="w-full rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 text-ui-sm text-zinc-100"
                    />
                </label>
                <label className="block space-y-1">
                    <span className="text-ui-2xs text-zinc-500">Max leverage</span>
                    <input
                        type="number"
                        min={1}
                        max={50}
                        step={1}
                        required
                        value={maxLeverageText}
                        onChange={e => setMaxLeverageText(e.target.value)}
                        className="w-full rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 text-ui-sm text-zinc-100"
                    />
                </label>
                <label className="block space-y-1">
                    <span className="text-ui-2xs text-zinc-500">Max notional ($)</span>
                    <input
                        type="number"
                        min={5}
                        max={250000}
                        step={50}
                        required
                        value={maxNotionalUsdText}
                        onChange={e => setMaxNotionalUsdText(e.target.value)}
                        className="w-full rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 text-ui-sm text-zinc-100"
                    />
                </label>
            </div>

            <div className="flex justify-end gap-2 pt-1">
                <button
                    type="submit"
                    disabled={saving}
                    data-testid="exchange-save-btn"
                    className="motion-press inline-flex items-center gap-1.5 rounded-control border border-hairline bg-zinc-800 px-3 py-1.5 text-ui-dense font-semibold text-zinc-300 transition-colors hover:border-line hover:bg-zinc-700 hover:text-zinc-100 disabled:opacity-40"
                >
                    {saving ? 'Encrypting & saving…' : 'Save encrypted key'}
                </button>
            </div>
        </form>
    );
};
