/**
 * AmtAuditCard — the AMT Auction Audit body rendered inside `ToolVisualCard`
 * when an `amt_auction_snapshot` / `august_offline_amt_snapshot` payload
 * appears. Matte monochrome: zinc greys and the surface/hairline tokens only;
 * emerald/rose reach the chrome only through `utils/runStatus.ts` › `toneClass`.
 *
 * Everything printed here is read straight off `AmtVisualModel` — no value is
 * invented, a null stays a dash, and every missing feed is named in the
 * missing-feeds line.
 */

import React, { useState } from 'react';
import { Check, Minus, X } from '../../shared/Icons';
import type { AmtAction, AmtScenarioId, AmtVisualModel } from '../../../services/trade/amtVisualCore';
import { rovingKeyDown } from '../../shared/rovingKeys';
import { toneClass } from '../../../utils/runStatus';
import { fmtPrice } from '../../../utils/formatters';

/** 0..1 fraction -> a CSS width/left percentage string. */
const pct = (fraction: number): string => `${(Math.min(1, Math.max(0, fraction)) * 100).toFixed(2)}%`;

const word = (v: string | null): string => (v === null ? '—' : v.replace(/_/g, ' '));

const fmtOpt = (v: number | null, digits = 2): string =>
    v === null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;

const ACTION_CLASS: Record<AmtAction, string> = {
    LONG_SETUP: `${toneClass('positive', 'border')} ${toneClass('positive', 'surface')} ${toneClass('positive')}`,
    SHORT_SETUP: `${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} ${toneClass('negative')}`,
    PAUSE_TRADING: `${toneClass('negative', 'border')} ${toneClass('negative', 'strongSurface')} ${toneClass('negative', 'softText')}`,
    WATCH: 'border-zinc-500 bg-zinc-800 text-zinc-100',
    WAIT: 'border-hairline bg-surface-page text-zinc-300',
};

const GateRow: React.FC<{ testId: string; label: string; value: boolean | null }> = ({ testId, label, value }) => {
    const tone = value === true
        ? `${toneClass('positive', 'border')} ${toneClass('positive', 'surface')} ${toneClass('positive')}`
        : value === false
            ? `${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} ${toneClass('negative')}`
            : 'border-hairline bg-surface-page text-zinc-500';
    return (
        <div
            data-testid={testId}
            data-state={value === null ? 'unknown' : value ? 'pass' : 'fail'}
            className="flex items-center gap-2 font-mono text-ui-2xs"
        >
            <span
                aria-hidden="true"
                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-badge border ${tone}`}
            >
                {value === true ? <Check className="h-3 w-3" /> : value === false ? <X className="h-3 w-3" /> : <Minus className="h-3 w-3" />}
            </span>
            <span className="min-w-0 flex-1 truncate text-zinc-300">{label}</span>
            <span className="shrink-0 tabular-nums text-zinc-500">
                {value === null ? 'not reported' : value ? 'true' : 'false'}
            </span>
        </div>
    );
};

export const AmtAuditVisualBody: React.FC<{ visual: AmtVisualModel }> = ({ visual }) => {
    const activeId: AmtScenarioId = visual.scenarios.find(s => s.active)?.id
        ?? visual.scenarios[0]?.id
        ?? 'hvn_chop';
    // The active branch is the default tab; once the trader clicks a tab the
    // pick survives until the visual itself changes (the card is keyed by
    // toolCallId, so a new snapshot mounts fresh).
    const [picked, setPicked] = useState<AmtScenarioId | null>(null);
    const tab = picked ?? activeId;
    const selected = visual.scenarios.find(s => s.id === tab) ?? visual.scenarios[0];
    const vb = visual.valueBar;
    const deltaTone = visual.deltaSign === 'positive'
        ? toneClass('positive')
        : visual.deltaSign === 'negative'
            ? toneClass('negative')
            : 'text-zinc-300';

    return (
        <div data-testid="amt-audit-card" className="space-y-2.5">
            {/* Symbol · action badge · zone · session */}
            <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-ui-xs font-semibold text-zinc-100">{visual.symbol}</span>
                <span
                    data-testid="amt-action"
                    className={`rounded-badge border px-2 py-0.5 font-mono text-ui-2xs font-semibold uppercase tracking-wider ${ACTION_CLASS[visual.action]}`}
                >
                    {visual.action}
                </span>
                <span className="rounded-badge border border-hairline bg-surface-page px-2 py-0.5 font-mono text-ui-2xs text-zinc-300">
                    Zone <span className="text-zinc-100">{word(visual.zone)}</span>
                </span>
                <span className="rounded-badge border border-hairline bg-surface-page px-2 py-0.5 font-mono text-ui-2xs text-zinc-300">
                    Session <span className="text-zinc-100">{word(visual.session)}</span>
                </span>
            </div>

            {/* Value Area bar: VAL — POC — VAH, price marker, HVN / LVN marks, pure CSS widths */}
            <div data-testid="amt-value-bar" className="space-y-1.5 rounded-control border border-hairline bg-surface-page/70 p-2.5">
                <div className="flex items-center justify-between font-mono text-ui-2xs">
                    <span className="text-zinc-400">Value Area</span>
                    <span className="tabular-nums text-zinc-500">
                        {fmtPrice(visual.levels.val)} – {fmtPrice(visual.levels.vah)}
                    </span>
                </div>
                <div
                    role="img"
                    aria-label={`Value area: VAL ${visual.levels.val}, POC ${visual.levels.poc}, VAH ${visual.levels.vah}, price ${visual.price}`}
                    className="relative h-6 w-full overflow-hidden rounded-control border border-hairline bg-zinc-800/80"
                >
                    {vb.lvnStartFrac !== null && vb.lvnEndFrac !== null && (
                        <div
                            data-amt-mark="lvn"
                            className="absolute inset-y-0 border-x border-dashed border-zinc-500/70 bg-white/[0.04]"
                            style={{
                                left: pct(Math.min(vb.lvnStartFrac, vb.lvnEndFrac)),
                                width: pct(Math.abs(vb.lvnEndFrac - vb.lvnStartFrac)),
                            }}
                        />
                    )}
                    <div
                        data-amt-mark="value-area"
                        className="absolute inset-y-1 rounded-badge border border-zinc-600/70 bg-white/[0.07]"
                        style={{ left: pct(vb.valFrac), width: pct(Math.max(0, vb.vahFrac - vb.valFrac)) }}
                    />
                    <div
                        data-amt-mark="poc"
                        className="absolute inset-y-0 w-px bg-zinc-400"
                        style={{ left: pct(vb.pocFrac) }}
                        title={`POC ${fmtPrice(visual.levels.poc)}`}
                    />
                    {vb.hvnFrac !== null && (
                        <div
                            data-amt-mark="hvn"
                            className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-zinc-300/80"
                            style={{ left: pct(vb.hvnFrac) }}
                            title={`HVN ${fmtPrice(visual.hvn ?? 0)}`}
                        />
                    )}
                    <div
                        data-amt-mark="price"
                        className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-zinc-100"
                        style={{ left: pct(vb.priceFrac) }}
                        title={`Last closed bar ${fmtPrice(visual.price)}`}
                    />
                </div>
                <div className="flex items-baseline justify-between font-mono text-ui-2xs tabular-nums">
                    <span className="text-zinc-400">VAL <span className="text-zinc-200">{fmtPrice(visual.levels.val)}</span></span>
                    <span className="text-zinc-400">POC <span className="text-zinc-200">{fmtPrice(visual.levels.poc)}</span></span>
                    <span className="text-zinc-400">VAH <span className="text-zinc-200">{fmtPrice(visual.levels.vah)}</span></span>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-ui-2xs tabular-nums text-zinc-400">
                    <span>Last close <span className="text-zinc-100">{fmtPrice(visual.price)}</span></span>
                    <span>HVN <span className="text-zinc-200">{visual.hvn === null ? '—' : fmtPrice(visual.hvn)}</span></span>
                    <span>
                        LVN <span className="text-zinc-200">
                            {visual.lvnZone === null
                                ? '—'
                                : `${fmtPrice(visual.lvnZone[0])}–${fmtPrice(visual.lvnZone[1])}`}
                        </span>
                    </span>
                </div>
            </div>

            {/* Effort vs Result pill + 2-step gate checklist */}
            <div className="flex flex-wrap items-start gap-2">
                <span
                    data-testid="amt-effort-pill"
                    className="rounded-control border border-hairline bg-surface-page px-2.5 py-1 font-mono text-ui-2xs text-zinc-200"
                >
                    Effort vs Result · <span className="text-zinc-100">{word(visual.effortResult)}</span>
                    <span className="text-zinc-500"> · VSA {word(visual.vsaTier)}</span>
                    <span className="text-zinc-500"> · Δ <span className={deltaTone}>{word(visual.deltaSign)}</span></span>
                </span>
                <div className="min-w-[200px] flex-1 space-y-1 rounded-control border border-hairline bg-surface-page/70 p-2">
                    <GateRow testId="amt-gate-step1" label="Step 1 · Anomaly at location" value={visual.step1} />
                    <GateRow testId="amt-gate-step2" label="Step 2 · Aggressive confirmation" value={visual.step2} />
                </div>
            </div>

            {/* 4-branch conditional scenario tabs (keyboard: roving tablist) */}
            <div className="space-y-1.5">
                <div
                    role="tablist"
                    aria-label="AMT conditional scenario branches"
                    onKeyDown={rovingKeyDown({ role: 'tab', activate: true })}
                    className="flex flex-wrap items-center gap-1"
                >
                    {visual.scenarios.map(s => {
                        const isSelected = s.id === tab;
                        return (
                            <button
                                key={s.id}
                                type="button"
                                role="tab"
                                aria-selected={isSelected}
                                tabIndex={isSelected ? 0 : -1}
                                data-testid={`amt-scenario-tab-${s.id}`}
                                data-active={s.active ? 'true' : 'false'}
                                onClick={() => setPicked(s.id)}
                                className={`flex h-6 min-w-6 items-center gap-1.5 rounded-control border px-2 text-ui-2xs font-medium transition-colors ${
                                    isSelected
                                        ? 'border-zinc-500 bg-zinc-800 text-zinc-100'
                                        : 'border-hairline bg-surface-page text-zinc-400 hover:bg-surface-panel hover:text-zinc-200'
                                }`}
                            >
                                <span
                                    aria-hidden="true"
                                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${s.active ? 'bg-zinc-100' : 'bg-zinc-700'}`}
                                />
                                {s.label}
                            </button>
                        );
                    })}
                </div>
                {selected && (
                    <div
                        role="tabpanel"
                        data-testid={`amt-scenario-panel-${selected.id}`}
                        className="rounded-control border border-hairline bg-surface-page/70 px-2.5 py-2 text-ui-2xs leading-relaxed"
                    >
                        <div className="flex items-center justify-between gap-2 font-mono">
                            <span className="font-semibold uppercase tracking-wider text-zinc-300">{selected.label}</span>
                            <span className={selected.active ? 'text-zinc-200' : 'text-zinc-500'}>
                                {selected.active ? 'active branch' : 'inactive'}
                            </span>
                        </div>
                        <p className="mt-1 text-zinc-400">{selected.rule}</p>
                    </div>
                )}
            </div>

            {/* Supporting snapshot facts (all verbatim, nulls as dashes) */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-ui-2xs tabular-nums text-zinc-400">
                <span>Distance from VAL <span className="text-zinc-200">{fmtOpt(visual.distanceFromValAtr)} ATR</span></span>
                <span>VA overlap <span className="text-zinc-200">{visual.vaOverlapPct === null ? '—' : `${visual.vaOverlapPct.toFixed(1)}%`}</span></span>
                <span>BTC <span className="text-zinc-200">{word(visual.btcState)}</span></span>
                <span>Coin/BTC RS <span className="text-zinc-200">{word(visual.coinVsBtcRs)}</span></span>
                {visual.streak && (
                    <span>
                        Streak <span className="text-zinc-200">
                            {visual.streak.consecutiveWins ?? '—'}W / {visual.streak.consecutiveLosses ?? '—'}L
                        </span>
                    </span>
                )}
                {visual.event !== null && <span>Event <span className="text-zinc-200">{word(visual.event)}</span></span>}
                {visual.dominanceLegWait && (
                    <span className="text-zinc-500">BTC.D / TOTAL leg: WAIT (feed unavailable)</span>
                )}
            </div>

            {/* Missing feeds: always named, never assumed present */}
            <p data-testid="amt-missing-feeds" className="font-mono text-ui-2xs text-zinc-500">
                Missing feeds: {visual.missingFeeds.length > 0 ? visual.missingFeeds.join(', ') : 'none'}
            </p>
        </div>
    );
};

export default AmtAuditVisualBody;
