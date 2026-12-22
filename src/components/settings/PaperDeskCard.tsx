/**
 * PaperDeskCard — the read-only "Paper desk" card in Settings → Analysis,
 * rendered directly under the Quant engine toggle, only while that toggle is
 * ON and a status file exists.
 *
 * It never runs Python and has no controls to run anything: `quant/paper_desk.py`
 * › `write_status_file` writes `quant/state/paper_desk_status.json` atomically,
 * the Tauri command `paper_desk_status` (`src-tauri/src/commands/paper_desk.rs`)
 * reads it, `src/services/trade/paperDeskCore.ts` parses it, and this card
 * shows it. A missing number stays "—", never 0.
 */
import React, { useEffect, useState } from 'react';
import { fmtPercent } from '../../utils/formatters';
import { toneClass } from '../../utils/runStatus';
import { phtFullStamp } from '../../utils/timezone';
import {
    PAPER_DESK_CURVE_LABELS,
    parsePaperDeskStatus,
    type PaperDeskCheckState,
    type PaperDeskCurve,
    type PaperDeskModel,
    type PaperDeskVetoAudit,
} from '../../services/trade/paperDeskCore';

interface PaperDeskBridge {
    status: () => Promise<unknown>;
}

/** `window.electronAPI.paperDesk` (installed by `src/bridge/tauriBridge.ts` in
 *  the desktop shell); absent in a browser or a plain test process. */
const readPaperDeskBridge = (): PaperDeskBridge | undefined => {
    if (typeof window === 'undefined') return undefined;
    try {
        return (window as unknown as { electronAPI?: { paperDesk?: PaperDeskBridge } }).electronAPI?.paperDesk;
    } catch {
        return undefined;
    }
};

const DASH = '—';

const numText = (value: number | null, digits: number): string =>
    value === null ? DASH : value.toFixed(digits);

/** Percent in display units (already 0–100), two decimals, explicit sign. */
const signedPct = (value: number | null): string =>
    value === null ? DASH : `${value > 0 ? '+' : ''}${fmtPercent(value, 2)}`;

const pct = (value: number | null): string =>
    value === null ? DASH : fmtPercent(value, 2);

const countText = (value: number | null): string =>
    value === null ? DASH : String(Math.round(value));

const returnTone = (value: number | null): string =>
    value === null ? 'text-zinc-400' : toneClass(value >= 0 ? 'positive' : 'negative');

const CHECK_WORD: Record<PaperDeskCheckState, string> = {
    pass: 'Pass',
    fail: 'Fail',
    unknown: 'Unknown',
};

const checkTone = (state: PaperDeskCheckState): string => {
    if (state === 'pass') return `${toneClass('positive', 'surface')} ${toneClass('positive', 'softText')}`;
    if (state === 'fail') return `${toneClass('negative', 'surface')} ${toneClass('negative', 'softText')}`;
    return 'bg-zinc-800 text-zinc-400';
};

const CurveRow: React.FC<{ curve: PaperDeskCurve }> = ({ curve }) => (
    <div
        data-testid={`paper-desk-curve-${curve.id}`}
        className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 px-3 py-2 text-ui-dense"
    >
        <span className="w-24 shrink-0 font-medium text-zinc-200">{curve.label}</span>
        <span className="font-mono tabular-nums text-zinc-300" title="Paper equity, start 1.0000">
            {`equity ${numText(curve.equity, 4)}`}
        </span>
        <span className={`font-mono tabular-nums ${returnTone(curve.totalReturnPct)}`}>
            {`return ${signedPct(curve.totalReturnPct)}`}
        </span>
        <span className="font-mono tabular-nums text-zinc-300">
            {`max DD ${pct(curve.maxDrawdownPct)}`}
        </span>
        <span className="font-mono tabular-nums text-zinc-400">
            {`days ${countText(curve.days)}`}
        </span>
    </div>
);

/** Only the horizons that have a measured result are named. */
const vetoLine = (veto: PaperDeskVetoAudit): string => {
    const horizons = [
        { text: '1 day', value: veto.valueSaved1dPct, measured: veto.evaluated1d },
        { text: '7 days', value: veto.valueSaved7dPct, measured: veto.evaluated7d },
    ].filter(horizon => horizon.value !== null);
    if (horizons.length === 0) {
        return `Cloud veto counterfactual: nothing measured yet (${countText(veto.totalVetoes)} vetoes recorded).`;
    }
    const parts = horizons.map(horizon =>
        `${signedPct(horizon.value)} saved over ${horizon.text} `
        + `(${countText(horizon.measured)} of ${countText(veto.totalVetoes)} vetoes measured)`);
    return `Cloud veto counterfactual: ${parts.join(', ')}. Positive means the veto avoided a loss.`;
};

/** The card body for an already-parsed status: pure, no fetching. */
export const PaperDeskCardView: React.FC<{ model: PaperDeskModel; framed?: boolean }> = ({ model, framed = true }) => {
    const { graduation, veto, basket } = model;
    const hasPositions = basket.longs.length > 0 || basket.shorts.length > 0;
    const longText = basket.longs.length === 0
        ? 'none'
        : basket.longs.map(leg => `${leg.symbol} ${signedPct(leg.weight * 100)}`).join(', ');
    const shortText = basket.shorts.length === 0
        ? 'none'
        : basket.shorts.map(leg => `${leg.symbol} ${pct(leg.weight * 100)}`).join(', ');

    return (
        <section
            data-testid="paper-desk-card"
            className={
                framed
                    ? 'rounded-lg border border-hairline bg-surface-panel/50 px-4 py-3'
                    : 'py-3.5'
            }
        >
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <h3 className="text-ui-dense font-semibold text-zinc-200">Paper desk</h3>
                <span className="rounded-badge bg-zinc-800 px-1.5 py-0.5 font-mono text-ui-2xs uppercase tracking-wider text-zinc-400">
                    Paper results only
                </span>
            </div>
            <p className="mt-1 max-w-prose text-ui-xs leading-4 text-zinc-500">
                Simulated fills on a local paper ledger written by the quant desk. No live orders, no
                exchange account, no Python runs from the app — the app only reads the status file.
            </p>
            <p
                className="mt-1 font-mono text-ui-2xs tabular-nums text-zinc-500"
                data-testid="paper-desk-generated"
                title={model.generatedUtc ?? undefined}
            >
                {model.generatedUtc ? `Generated ${phtFullStamp(model.generatedUtc)} PHT` : 'Generated time not recorded'}
            </p>

            {model.initialized === false && (
                <p className="mt-2 text-ui-xs leading-4 text-zinc-400">
                    {model.message ?? 'No paper rebalance has been recorded yet.'}
                </p>
            )}

            <div className="mt-3 divide-y divide-hairline rounded-control border border-hairline">
                {model.curves.map(curve => (
                    <CurveRow key={curve.id} curve={curve} />
                ))}
            </div>

            <div className="mt-3" data-testid="paper-desk-days-live">
                <div className="flex items-baseline justify-between gap-3 text-ui-dense">
                    <span className="text-zinc-400">Days live</span>
                    <span className="font-mono tabular-nums text-zinc-200">
                        {graduation.daysLive === null
                            ? DASH
                            : `${countText(graduation.daysLive)} of ${countText(graduation.targetDays)}`}
                    </span>
                </div>
                <div
                    className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800"
                    role="progressbar"
                    aria-label="Paper desk days live"
                    aria-valuemin={0}
                    aria-valuemax={graduation.targetDays}
                    aria-valuenow={graduation.daysLive ?? undefined}
                >
                    {graduation.daysProgress !== null && (
                        <div
                            className="h-full rounded-full bg-zinc-400"
                            style={{ width: `${Math.round(graduation.daysProgress * 1000) / 10}%` }}
                        />
                    )}
                </div>
            </div>

            <div className="mt-3" data-testid="paper-desk-graduation">
                <p className="text-ui-2xs uppercase tracking-wider text-zinc-500">Graduation checks</p>
                <ul className="mt-1 space-y-1">
                    {graduation.checks.map(check => (
                        <li key={check.id} className="flex items-center justify-between gap-3 text-ui-dense">
                            <span className="text-zinc-400">{check.label}</span>
                            <span
                                data-testid={`paper-desk-graduation-${check.id}`}
                                className={`shrink-0 rounded-badge px-1.5 py-0.5 font-mono text-ui-2xs uppercase tracking-wider ${checkTone(check.state)}`}
                            >
                                {CHECK_WORD[check.state]}
                            </span>
                        </li>
                    ))}
                </ul>
            </div>

            <p className="mt-3 text-ui-dense leading-5 text-zinc-400" data-testid="paper-desk-veto">
                {vetoLine(veto)}
            </p>

            <div className="mt-3 text-ui-dense leading-5" data-testid="paper-desk-basket">
                <p className="text-ui-2xs uppercase tracking-wider text-zinc-500">
                    Current basket{basket.curve ? ` · ${PAPER_DESK_CURVE_LABELS[basket.curve]}` : ''}
                </p>
                {hasPositions ? (
                    <>
                        <p className="mt-1 text-zinc-400">
                            Long: <span className="font-mono tabular-nums text-zinc-200">{longText}</span>
                        </p>
                        <p className="text-zinc-400">
                            Short: <span className="font-mono tabular-nums text-zinc-200">{shortText}</span>
                        </p>
                    </>
                ) : (
                    <p className="mt-1 text-zinc-500">No open positions recorded.</p>
                )}
            </div>
        </section>
    );
};

/**
 * The mounted card: reads the status file only while `enabled`, and renders
 * nothing until a parsed status exists (so the settings page changes by
 * nothing when either is missing). `framed={false}` fits it inside a settings
 * group's row rhythm without a second border.
 */
export const PaperDeskCard: React.FC<{ enabled: boolean; framed?: boolean }> = ({ enabled, framed = true }) => {
    const [model, setModel] = useState<PaperDeskModel | null>(null);

    useEffect(() => {
        if (!enabled) return undefined;
        const bridge = readPaperDeskBridge();
        if (!bridge) return undefined;
        let alive = true;
        void bridge
            .status()
            .then((raw: unknown) => {
                if (alive) setModel(parsePaperDeskStatus(raw));
            })
            .catch((error: unknown) => {
                console.warn('[PaperDeskCard] paper_desk_status failed', error);
                if (alive) setModel(null);
            });
        return () => {
            alive = false;
        };
    }, [enabled]);

    if (!enabled || !model) return null;
    return <PaperDeskCardView model={model} framed={framed} />;
};

export default PaperDeskCard;
