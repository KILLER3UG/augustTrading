/**
 * CsvFillImportCard — import closed fills from a public exchange CSV export
 * into the real journal. Preview first, then append; paper balances never move.
 */
import React, { useCallback, useRef, useState } from 'react';
import type { LoggedTrade } from '../../types/trade';
import type { CsvImportResult } from '../../services/tracking/csvFillImportCore';
// The Rust parser inside Tauri, the identical TypeScript parser elsewhere.
import { parseExchangeFillsCsv } from '../../services/trade/rustQuantBridge';
import { toneClass } from '../../utils/runStatus';

const FORMAT_LABEL: Record<string, string> = {
    binance: 'Binance',
    bybit: 'Bybit',
    okx: 'OKX',
    hyperliquid: 'Hyperliquid',
    generic: 'Generic',
};

const BUTTON = 'min-h-[28px] rounded-control border border-hairline px-3 py-1.5 text-ui-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const QUIET = `${BUTTON} bg-surface-panel text-zinc-200 hover:border-line hover:bg-zinc-800`;
const PRIMARY = `${BUTTON} border-zinc-100 bg-zinc-100 text-zinc-950 hover:bg-white`;

export interface CsvFillImportCardProps {
    loggedTrades?: LoggedTrade[];
    onImportTrades?: (rows: LoggedTrade[]) => void | Promise<void>;
}

export const CsvFillImportCard: React.FC<CsvFillImportCardProps> = ({ loggedTrades = [], onImportTrades }) => {
    const inputRef = useRef<HTMLInputElement | null>(null);
    const [preview, setPreview] = useState<CsvImportResult | null>(null);
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState('');
    const [error, setError] = useState('');

    const choose = useCallback(() => inputRef.current?.click(), []);

    const read = useCallback(async (file: File | null) => {
        if (!file) return;
        setError('');
        setNote('');
        setPreview(null);
        try {
            const text = await file.text();
            const result = await parseExchangeFillsCsv(text, loggedTrades);
            setPreview(result);
            if (result.detectedFormat === 'unknown') {
                setError(result.errors[0]?.reason || 'This CSV does not match a supported exchange export.');
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            if (inputRef.current) inputRef.current.value = '';
        }
    }, [loggedTrades]);

    const confirm = useCallback(async () => {
        if (!preview || preview.rows.length === 0) return;
        setBusy(true);
        setError('');
        try {
            await onImportTrades?.(preview.rows);
            setNote(`Imported ${preview.rows.length} real fill${preview.rows.length === 1 ? '' : 's'} from ${FORMAT_LABEL[preview.detectedFormat] || preview.detectedFormat}.`);
            setPreview(null);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    }, [preview, onImportTrades]);

    return (
        <section className="rounded-lg border border-hairline bg-surface-panel/50 p-4" data-testid="csv-fill-import-card" data-settings-row>
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <h3 className="text-ui-dense font-semibold text-zinc-200">Import exchange fills</h3>
                    <p className="mt-1 max-w-prose text-ui-xs leading-4 text-zinc-500">
                        Import a closed-fill CSV exported from Binance, Bybit, OKX or Hyperliquid. Rows are parsed locally,
                        deduplicated by fingerprint, and added to the real journal — no keys, no orders, no paper balance changes.
                    </p>
                </div>
                <span className="rounded-control border border-hairline bg-surface-page px-2 py-1 font-mono text-ui-2xs tabular-nums text-zinc-500">
                    CSV
                </span>
            </div>

            <input
                ref={inputRef}
                type="file"
                accept=".csv,text/csv"
                className="hidden"
                data-testid="csv-fill-import-input"
                onChange={e => { void read(e.target.files?.[0] ?? null); }}
            />
            <div className="mt-3 flex flex-wrap items-center gap-2">
                <button type="button" className={QUIET} onClick={choose} disabled={busy}>
                    Choose CSV…
                </button>
                {preview && (
                    <button type="button" className={QUIET} onClick={() => { setPreview(null); setError(''); }} disabled={busy}>
                        Cancel
                    </button>
                )}
            </div>

            {error && <p className={`mt-2 text-ui-xs leading-4 ${toneClass('negative')}`} role="status">{error}</p>}
            {note && <p className={`mt-2 text-ui-xs leading-4 ${toneClass('positive')}`} role="status">{note}</p>}

            {preview && preview.detectedFormat !== 'unknown' && (
                <div className="mt-3 rounded-control border border-hairline bg-surface-page/50 p-3">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-ui-2xs tabular-nums text-zinc-400">
                        <span className="uppercase tracking-wider text-zinc-500">{FORMAT_LABEL[preview.detectedFormat] || preview.detectedFormat}</span>
                        <span>{preview.rows.length} new real fill{preview.rows.length === 1 ? '' : 's'}</span>
                        <span>{preview.duplicateCount} duplicate{preview.duplicateCount === 1 ? '' : 's'} skipped</span>
                        <span>{preview.skippedZeroPnlOpenings} opening row{preview.skippedZeroPnlOpenings === 1 ? '' : 's'} skipped</span>
                    </div>

                    {preview.rows.length > 0 && (
                        <div className="mt-2 overflow-x-auto rounded-control border border-hairline">
                            <table className="w-full min-w-[420px] text-left text-ui-2xs">
                                <thead className="bg-surface-panel/80 text-zinc-500">
                                    <tr>
                                        <th className="px-2 py-1 font-medium">Symbol</th>
                                        <th className="px-2 py-1 font-medium">Side</th>
                                        <th className="px-2 py-1 font-medium">Outcome</th>
                                        <th className="px-2 py-1 font-medium text-right">Net PnL</th>
                                        <th className="px-2 py-1 font-medium">Date</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-hairline font-mono tabular-nums text-zinc-300">
                                    {preview.rows.slice(0, 5).map(row => (
                                        <tr key={row.id}>
                                            <td className="px-2 py-1">{row.analysis.coinName}</td>
                                            <td className="px-2 py-1">{row.analysis.direction}</td>
                                            <td className="px-2 py-1">{row.outcome}</td>
                                            <td className={`px-2 py-1 text-right ${(row.pnlAmount ?? 0) >= 0 ? toneClass('positive') : toneClass('negative')}`}>
                                                {row.pnlAmount != null ? row.pnlAmount.toFixed(2) : '—'}
                                            </td>
                                            <td className="px-2 py-1 text-zinc-500">{row.timestamp.slice(0, 10)}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}

                    {preview.errors.length > 0 && (
                        <details className="mt-2 text-ui-2xs text-zinc-500">
                            <summary className="cursor-pointer select-none">{preview.errors.length} line error{preview.errors.length === 1 ? '' : 's'}</summary>
                            <ul className="mt-1 space-y-0.5">
                                {preview.errors.slice(0, 5).map(e => (
                                    <li key={`${e.line}:${e.reason}`}>line {e.line}: {e.reason}</li>
                                ))}
                            </ul>
                        </details>
                    )}

                    <div className="mt-2 flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            className={PRIMARY}
                            data-testid="csv-fill-import-confirm"
                            disabled={busy || preview.rows.length === 0}
                            onClick={() => { void confirm(); }}
                        >
                            {busy ? 'Importing…' : `Import ${preview.rows.length} fill${preview.rows.length === 1 ? '' : 's'}`}
                        </button>
                        <span className="text-ui-2xs text-zinc-600">Real fills only; paper balances are untouched.</span>
                    </div>
                </div>
            )}
        </section>
    );
};

export default CsvFillImportCard;
