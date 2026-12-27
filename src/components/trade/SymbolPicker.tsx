/** Search and pick a coin, from every USDT perpetual on Binance. */

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Search } from '../shared/Icons';
import type { SymbolMeta } from '../../services/analysis/MarketDataService';
import { display as symbolDisplay } from '../../utils/symbol';
import { shouldOpenUpward } from '../../utils/popoverPlacement';
import { toneClass } from '../../utils/runStatus';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import { listCursorFor } from '../../utils/listKeyboard';
import { useFlipList } from '../../hooks/useFlipList';

interface SymbolPickerProps {
    symbols: SymbolMeta[];
    value: string;
    onChange: (symbol: string) => void;
    /** Adds the screener and the pinned signals below the list. */
    onOpenScreener?: () => void;
    onOpenWatchList?: () => void;
    watchOpenCount?: number;
}

const display: (symbol: string) => string = symbolDisplay;

export const SymbolPicker: React.FC<SymbolPickerProps> = ({
    symbols, value, onChange, onOpenScreener, onOpenWatchList, watchOpenCount = 0,
}) => {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [cursor, setCursor] = useState(0);
    // The focus stays in the search box while the arrows move through the list.
    const listId = useId();
    const rowId = (i: number): string => `${listId}-row-${i}`;
    const [anchor, setAnchor] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0 });
    const triggerRef = useRef<HTMLButtonElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const listRef = useRef<HTMLDivElement | null>(null);

    // Also when the focus is not in the search box, whose own handler covers that case.
    useEscapeClose(open, () => setOpen(false));

    // Names that start with the text first. Within each group, by volume, which is the order they arrive in.
    const filtered = useMemo(() => {
        const q = query.trim().toUpperCase();
        if (!q) return symbols;
        const starts: SymbolMeta[] = [];
        const includes: SymbolMeta[] = [];
        for (const s of symbols) {
            if (s.symbol.startsWith(q) || s.baseAsset.startsWith(q)) starts.push(s);
            else if (s.symbol.includes(q) || s.baseAsset.toUpperCase().includes(q)) includes.push(s);
        }
        return [...starts, ...includes];
    }, [symbols, query]);
    const flipSignature = useMemo(() => filtered.map(s => s.symbol).join('|'), [filtered]);
    const flipRef = useFlipList<HTMLDivElement>(flipSignature);

    useEffect(() => {
        if (open) {
            setQuery('');
            setCursor(0);
            window.setTimeout(() => inputRef.current?.focus(), 0);
        }
    }, [open]);

    // `scrollIntoView` is missing in jsdom.
    useEffect(() => {
        if (!open) return;
        const row = listRef.current?.querySelector<HTMLElement>(`[data-idx="${cursor}"]`);
        row?.scrollIntoView?.({ block: 'nearest' });
    }, [cursor, open]);

    const commit = (symbol: string): void => {
        onChange(symbol);
        setOpen(false);
    };

    // Drawn in <body>, because the strip that holds the button would cut the list off.
    /** The tallest it gets: the list, the search row and the border. Used to choose between opening up and down. */
    const PANEL_MAX_H = 364;
    const toggle = (): void => {
        const r = triggerRef.current?.getBoundingClientRect();
        if (r) {
            // The message box is at the bottom of the window, so there it opens upward.
            const left = Math.min(r.left, Math.max(8, window.innerWidth - 336));
            setAnchor(shouldOpenUpward(r, PANEL_MAX_H)
                ? { left, bottom: window.innerHeight - r.top + 4 }
                : { left, top: r.bottom + 4 });
        }
        setOpen(o => !o);
    };

    const active = filtered[cursor];

    return (
        <div className="relative">
            <button
                ref={triggerRef}
                type="button"
                aria-label="Trade symbol"
                aria-haspopup="listbox"
                aria-expanded={open}
                data-testid="symbol-picker-trigger"
                onClick={toggle}
                className="flex items-center gap-1.5 min-h-7 rounded-control px-2 py-1 text-ui-caption font-bold text-zinc-100 transition-colors hover:bg-zinc-800"
            >
                {display(value)}
                <ChevronDown className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" />
            </button>
            {open && createPortal(
                <>
                    {/* z-shield, so that a click in the chat beside the chart closes the list too. */}
                    <div className="fixed inset-0 z-shield" aria-hidden="true" onClick={() => setOpen(false)} />
                    <div
                        data-testid="symbol-picker"
                        className={`fixed z-flyout w-80 overflow-hidden rounded-card border border-hairline bg-surface-panel shadow-elevated ${anchor.bottom !== undefined ? 'motion-popover-in' : 'motion-popover-down'}`}
                        style={anchor}
                    >
                        <div className="flex items-center gap-2 border-b border-hairline px-3 py-2">
                            <Search className="h-3.5 w-3.5 shrink-0 text-zinc-500" aria-hidden="true" />
                            <input
                                ref={inputRef}
                                value={query}
                                onChange={e => { setQuery(e.target.value); setCursor(0); }}
                                onKeyDown={e => {
                                    const next = listCursorFor(e.key, cursor, filtered.length);
                                    if (next !== null) { e.preventDefault(); setCursor(next); }
                                    else if (e.key === 'Enter') { e.preventDefault(); if (active) commit(active.symbol); }
                                    else if (e.key === 'Escape') {
                                        // Escape must not go on to the app, where it stops the running reply.
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setOpen(false);
                                    }
                                }}
                                placeholder="Search symbol…"
                                role="combobox"
                                aria-expanded
                                aria-autocomplete="list"
                                aria-controls={listId}
                                aria-activedescendant={filtered.length > 0 ? rowId(cursor) : undefined}
                                aria-label="Search symbols"
                                className="min-w-0 flex-1 bg-transparent text-ui-caption text-zinc-100 placeholder-zinc-500 focus:outline-none"
                            />
                        </div>
                        <div
                            ref={el => { listRef.current = el; flipRef.current = el; }}
                            id={listId}
                            role="listbox"
                            aria-label="Symbols"
                            className="relative max-h-80 overflow-y-auto custom-scrollbar"
                            data-testid="symbol-picker-list"
                        >
                            {filtered.length === 0 ? (
                                <p role="presentation" className="px-3 py-6 text-center text-ui-dense text-zinc-500" data-testid="symbol-picker-empty">
                                    No symbol matches &quot;{query}&quot;.
                                </p>
                            ) : filtered.map((s, i) => (
                                <button
                                    key={s.symbol}
                                    data-flip-key={s.symbol}
                                    type="button"
                                    id={rowId(i)}
                                    role="option"
                                    aria-selected={i === cursor}
                                    tabIndex={-1}
                                    data-idx={i}
                                    data-testid={`symbol-row-${s.symbol}`}
                                    onMouseEnter={() => setCursor(i)}
                                    onClick={() => commit(s.symbol)}
                                    className={`flex w-full items-center gap-2 px-3 py-1.5 text-left min-h-7 ${i === cursor ? 'bg-zinc-800' : 'hover:bg-zinc-800'}`}
                                >
                                    <span className="min-w-0 flex-1 truncate font-figure text-ui-sm font-medium text-zinc-100" title={display(s.symbol)}>{display(s.symbol)}</span>
                                    <span className="shrink-0 font-figure text-ui-dense tabular-nums text-zinc-300">
                                        {s.lastPrice > 0 ? s.lastPrice.toLocaleString(undefined, { maximumFractionDigits: s.lastPrice < 1 ? 6 : 2 }) : '—'}
                                    </span>
                                    <span className={`w-14 shrink-0 text-right font-figure text-ui-xs tabular-nums ${s.changePercent24h >= 0 ? toneClass('positive') : toneClass('negative')}`}>
                                        {s.changePercent24h >= 0 ? '+' : ''}{s.changePercent24h.toFixed(1)}%
                                    </span>
                                </button>
                            ))}
                        </div>
                        {(onOpenScreener || onOpenWatchList) && (
                            <div className="flex items-center gap-1 border-t border-hairline px-2 py-1.5">
                                {onOpenScreener && (
                                    <button type="button" data-testid="screener-trigger"
                                        onClick={() => { setOpen(false); onOpenScreener(); }}
                                        aria-label="Open market screener" title="Scan every USDT perp"
                                        className="flex flex-1 items-center justify-center gap-1.5 rounded-control px-2 py-1 text-ui-dense text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100">
                                        Screener
                                    </button>
                                )}
                                {onOpenWatchList && (
                                    <button type="button" data-testid="trade-pinned-trigger"
                                        onClick={() => { setOpen(false); onOpenWatchList(); }}
                                        aria-label={`Pinned signals, ${watchOpenCount} open`}
                                        title="Pinned signals"
                                        className="flex flex-1 items-center justify-center gap-1.5 rounded-control px-2 py-1 text-ui-dense text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100">
                                        Pinned{watchOpenCount > 0 ? ` · ${watchOpenCount}` : ''}
                                    </button>
                                )}
                            </div>
                        )}
                        <div className="flex justify-between gap-3 whitespace-nowrap border-t border-hairline px-3 py-1.5 text-ui-xs text-zinc-600">
                            <span>{filtered.length} of {symbols.length} USDT perps</span><span>↑↓ move · ↵ select</span>
                        </div>
                    </div>
                </>,
                document.body,
            )}
        </div>
    );
};

export default React.memo(SymbolPicker);
