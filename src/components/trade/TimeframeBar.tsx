/** Picks the timeframe. The chart and the message box share one saved list of timeframes. */
import React, { useRef, useState } from 'react';
import { Check, ChevronDown, Settings } from '../shared/Icons';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import { shouldOpenUpward } from '../../utils/popoverPlacement';
import { readTfBarSelection, writeTfBarSelection } from './chart/timeframeSelection';
import { CHART_INTERVALS, type ChartInterval } from '../../utils/chartIntervals';

import { rovingKeyDown, focusFirstMenuItem } from '../shared/rovingKeys';
interface TimeframeBarProps {
    interval: ChartInterval;
    onIntervalChange: (next: ChartInterval) => void;
    /** Shown after the timeframes. */
    children?: React.ReactNode;
    className?: string;
    /** One button with a menu, for the message box. */
    compact?: boolean;
    /** Never wrap to a second line. */
    noWrap?: boolean;
}

const TimeframeBar: React.FC<TimeframeBarProps> = ({ interval, onIntervalChange, children, className, compact = false, noWrap = false }) => {
    const [open, setOpen] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    /* In the message box, at the bottom of the window, there is no room for the menus below it. */
    const [menuUp, setMenuUp] = useState(false);
    const [pickerUp, setPickerUp] = useState(false);
    const chipRef = useRef<HTMLButtonElement>(null);
    const gearRef = useRef<HTMLButtonElement>(null);
    const MENU_H = 208;
    const PICKER_H = 300;
    useEscapeClose(open, () => setOpen(false));
    useEscapeClose(menuOpen, () => setMenuOpen(false));
    // Read once and not on each render: the chart re-renders on every price.
    const [bar, setBar] = useState<ChartInterval[]>(() => readTfBarSelection());
    const shownIntervals = CHART_INTERVALS.filter(tf => bar.includes(tf) || tf === interval);

    const toggle = (tf: ChartInterval): void => {
        // Read it again, because the other bar may have changed it.
        const current = readTfBarSelection();
        const next = current.includes(tf) ? current.filter(x => x !== tf) : [...current, tf];
        writeTfBarSelection(next);
        setBar(next);
        setOpen(false);
    };

    return (
        <div className={`relative flex shrink-0 ${noWrap ? 'flex-nowrap gap-0.5' : 'flex-wrap gap-1'} items-center ${className ?? 'px-3 py-1.5'}`}>
            {compact ? (
                <>
                    <button type="button" data-testid="tf-compact" ref={chipRef}
                        aria-haspopup="menu" aria-expanded={menuOpen}
                        aria-label={`Timeframe ${interval} — change`}
                        onClick={() => {
                            const el = chipRef.current;
                            if (el) setMenuUp(shouldOpenUpward(el.getBoundingClientRect(), MENU_H));
                            setMenuOpen(v => !v);
                        }}
                        className="flex items-center gap-1 rounded-control px-2 py-1 text-ui-dense font-semibold text-zinc-200 transition-colors hover:bg-zinc-800">
                        {interval}
                        <ChevronDown className={`h-3 w-3 text-zinc-500 transition-transform ${menuOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                    </button>
                    {menuOpen && (
                        <>
                            {/* z-shield, so that a click in the chat beside the chart closes the menu too. */}
                            <div className="fixed inset-0 z-shield" aria-hidden onClick={() => setMenuOpen(false)} />
                            <div role="menu" onKeyDown={rovingKeyDown({ role: 'menuitem' })} ref={focusFirstMenuItem} data-testid="tf-compact-menu"
                                className={`absolute left-0 ${menuUp ? 'motion-popover-in bottom-8' : 'motion-popover-down top-8'} z-flyout w-28 rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated`}>
                                {shownIntervals.map(tf => (
                                    <button key={tf} type="button" role="menuitem"
                                        onClick={() => { onIntervalChange(tf); setMenuOpen(false); }}
                                        aria-current={interval === tf ? 'true' : undefined}
                                        className={`flex w-full items-center justify-between rounded-control px-2 py-1 text-ui-dense transition-colors ${
                                            interval === tf ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
                                        }`}>
                                        {tf}
                                        {interval === tf && <Check className="h-3 w-3" aria-hidden="true" />}
                                    </button>
                                ))}
                            </div>
                        </>
                    )}
                </>
            ) : shownIntervals.map(tf => (
                <button
                    key={tf}
                    type="button"
                    onClick={() => onIntervalChange(tf)}
                    className={`inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-control ${noWrap ? 'px-1.5 py-1' : 'px-2.5 py-1'} font-figure text-ui-dense font-medium tabular-nums transition-colors ${
                        interval === tf ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'
                    }`}
                >
                    {tf}
                </button>
            ))}
            <button type="button" ref={gearRef}
                onClick={() => {
                    const el = gearRef.current;
                    if (el) setPickerUp(shouldOpenUpward(el.getBoundingClientRect(), PICKER_H));
                    setOpen(v => !v);
                }}
                aria-label="Customize timeframes" aria-expanded={open}
                title="Choose which timeframes show in this bar"
                className={`ml-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-control transition-colors ${
                    open ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'
                }`}>
                <Settings className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            {open && (
                <>
                    {/* z-shield, as above. */}
                    <div className="fixed inset-0 z-shield" aria-hidden onClick={() => setOpen(false)} />
                    <div className={`absolute left-2 ${pickerUp ? 'motion-popover-in bottom-9' : 'motion-popover-down top-9'} z-flyout w-40 rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated`} data-testid="tf-picker">
                        <p className="px-2 py-1 text-ui-2xs text-zinc-600">Timeframes</p>
                        <div className="grid grid-cols-2 gap-0.5">
                            {CHART_INTERVALS.map(tf => {
                                const isShown = bar.includes(tf) || tf === interval;
                                return (
                                    <button key={tf} type="button" onClick={() => toggle(tf)} disabled={tf === interval}
                                        aria-pressed={isShown}
                                        title={tf === interval ? 'The current timeframe always shows' : undefined}
                                        className={`flex items-center justify-between rounded-control px-2 py-1 text-ui-dense transition-colors hover:bg-zinc-800 disabled:opacity-40 ${
                                            isShown ? 'text-zinc-100' : 'text-zinc-500'
                                        }`}>
                                        {tf}
                                        <span aria-hidden>{isShown ? <Check className="h-3 w-3 text-zinc-400" aria-hidden="true" /> : null}</span>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                </>
            )}
            {children}
        </div>
    );
};

export default TimeframeBar;
