/**
 * One menu for the provider, the model and the thinking effort. They belong together, because the effort means
 * different things per model; "low" turns thinking off on GLM and DeepSeek. The menu opens upwards from the composer,
 * and the list of models to the right, or to the left when there is no room.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Box, Check, ChevronRight, RefreshIcon, Search, StarIcon, X } from './Icons';
import StatusPill from '../ui/StatusPill';
import type { ProviderConfig, RefreshModelsFn } from '../../types/provider';
import { isLocalBaseUrl } from '../../../shared/providerRequestPolicy.cjs';
import {
    isProviderReady,
    readStarredModels,
    resolveProviderModelLabel,
    writeStarredModels,
} from '../../utils/providerUtils';
import { isVisionModel } from '../../utils/modelUtils';
import { refreshStatusText } from '../../utils/modelRefreshStatus';
import { FLYOUT_VIEWPORT_MARGIN } from './flyoutLayout';
import {
    EFFORT_CHOICES,
    effortAtIndex,
    effortChoiceOf,
    effortIndexOf,
    effortShortcutHint,
    type EffortChoice,
} from './effortScale';

const MAIN_W = 320;
const PROVIDER_W = 220;
const GAP = 4;
const MAX_H = 420;

/** The trigger's viewport rect, read once at open time. */
export interface ModelMenuAnchor {
    top: number;
    bottom: number;
    left: number;
    right: number;
}

interface ModelMenuProps {
    providers: ProviderConfig[];
    /** `"<provider>::<model>"` */
    value: string;
    onChange: (value: string) => void;
    /** Missing for a bot: it answers with its own settings, so the effort isn't shown. */
    effort?: EffortChoice;
    onEffortChange?: (id: EffortChoice) => void;
    showEffort?: boolean;
    /** Values already taken elsewhere, greyed and un-clickable. The panel seat
     *  picker uses it so one model cannot be added to the compare twice. */
    disabledValues?: ReadonlySet<string>;
    /** The single destination for "I want to configure providers". Two rows
     *  (`New provider` + `Manage models`) would be one place written twice. */
    onManageProviders?: () => void;
    /** Ask the provider(s) for their latest models. The menu shows the honest
     *  one-line outcome; absent, no Refresh button is drawn. */
    onRefreshModels?: RefreshModelsFn;
    anchor: ModelMenuAnchor;
    onClose: () => void;
    /** Focus lands here when the panel closes. Without it, closing a menu
     *  that was opened by keyboard leaves focus on `document.body`. */
    returnFocusTo?: HTMLElement | null;
}

interface Pos { top: number; left: number; maxHeight: number; openUp: boolean }
interface ProviderPanelPos { top: number; left: number }

/** Open upward from the trigger, because the composer's card is at the bottom
 *  of the screen; fall back to downward when there is genuinely more room
 *  below (a panel docked to the top of a tall viewport). */
const computeUpward = (anchor: ModelMenuAnchor, h: number): Pos => {
    const viewportH = window.innerHeight;
    const viewportW = window.innerWidth;
    const spaceAbove = anchor.top - GAP - FLYOUT_VIEWPORT_MARGIN;
    const spaceBelow = viewportH - anchor.bottom - GAP - FLYOUT_VIEWPORT_MARGIN;
    const usedH = Math.min(h, MAX_H, Math.max(160, Math.max(spaceAbove, spaceBelow)));
    const openUp = spaceAbove >= Math.min(h, MAX_H) || spaceAbove >= spaceBelow;
    const top = openUp
        ? Math.max(FLYOUT_VIEWPORT_MARGIN, anchor.top - GAP - usedH)
        : Math.min(viewportH - FLYOUT_VIEWPORT_MARGIN - usedH, anchor.bottom + GAP);
    let left = anchor.left;
    if (left + MAIN_W > viewportW - FLYOUT_VIEWPORT_MARGIN) {
        left = Math.max(FLYOUT_VIEWPORT_MARGIN, viewportW - MAIN_W - FLYOUT_VIEWPORT_MARGIN);
    }
    return { top, left, maxHeight: usedH, openUp };
};

/** The provider panel sits to the RIGHT of the main panel and flips to the
 *  left when the pair would run off the edge. */
const computeProviderPanel = (main: Pos): ProviderPanelPos => {
    const viewportW = window.innerWidth;
    const right = main.left + MAIN_W + GAP;
    const flips = right + PROVIDER_W > viewportW - FLYOUT_VIEWPORT_MARGIN;
    return { top: main.top, left: flips ? Math.max(FLYOUT_VIEWPORT_MARGIN, main.left - PROVIDER_W - GAP) : right };
};

interface MenuRow {
    value: string; id: string; label: string; providerName: string;
    vision: boolean; starred: boolean; disabled: boolean;
    /** The context window as short text (`1M`, `200K`), or null when the provider gave none. */
    ctx: string | null;
}

const compactTokens = (tokens?: number): string | null => {
    if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return null;
    if (tokens >= 1_000_000) {
        const m = Math.round(tokens / 100_000) / 10;
        return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`;
    }
    if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
    return String(tokens);
};

/** Some gateways list an entry named only "Free", with no model behind it. */
const isBareFreeEntry = (modelId: string, label: string): boolean =>
    modelId.trim().toLowerCase() === 'free' || label.trim().toLowerCase() === 'free';

const buildRows = (input: {
    source: ProviderConfig[];
    q: string; searching: boolean;
    starred: string[]; disabledValues?: ReadonlySet<string>;
}): MenuRow[] => {
    const out: MenuRow[] = [];
    for (const p of input.source) {
        for (const m of p.models) {
            const pair = `${p.id}::${m}`;
            const label = resolveProviderModelLabel(p, m);
            if (input.searching && !m.toLowerCase().includes(input.q) && !label.toLowerCase().includes(input.q)) continue;
            if (isBareFreeEntry(m, label)) continue;
            const override = p.modelOverrides?.[m];
            out.push({
                value: pair,
                id: m,
                label,
                providerName: p.name,
                vision: isVisionModel(m, override),
                starred: input.starred.includes(pair),
                disabled: input.disabledValues?.has(pair) ?? false,
                ctx: compactTokens(override?.contextWindow ?? p.modelContextWindows?.[m]),
            });
        }
    }
    return out.sort((a, b) => Number(b.starred) - Number(a.starred));
};

/** `Local` for a server on this computer or network, `API` for all others. Decided by the address, not the name. */
export const providerKindLabel = (provider: Pick<ProviderConfig, 'baseUrl'>): 'Local' | 'API' =>
    (isLocalBaseUrl(provider.baseUrl) ? 'Local' : 'API');

const REFRESH_STATUS_MS = 4_000;

const ModelMenu: React.FC<ModelMenuProps> = ({
    providers, value, onChange, effort = 'auto', onEffortChange,
    showEffort = true, disabledValues,
    onManageProviders, onRefreshModels, anchor, onClose, returnFocusTo,
}) => {
    const [refreshing, setRefreshing] = useState(false);
    const [refreshStatus, setRefreshStatus] = useState<string | null>(null);
    const statusTimerRef = useRef<number | null>(null);
    const clearRefreshStatus = useCallback((): void => {
        if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
        statusTimerRef.current = null;
        setRefreshStatus(null);
    }, []);
    useEffect(() => () => { if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current); }, []);
    const runRefresh = useCallback(async (): Promise<void> => {
        if (!onRefreshModels || refreshing) return;
        clearRefreshStatus();
        setRefreshing(true);
        let text: string;
        try {
            text = refreshStatusText(await onRefreshModels());
        } catch {
            text = refreshStatusText('error');
        }
        setRefreshing(false);
        setRefreshStatus(text);
        statusTimerRef.current = window.setTimeout(() => { statusTimerRef.current = null; setRefreshStatus(null); }, REFRESH_STATUS_MS);
    }, [onRefreshModels, refreshing, clearRefreshStatus]);
    const readyProviders = useMemo(() => providers.filter(isProviderReady), [providers]);
    const [activeProviderId, setActiveProviderId] = useState<string>(() => {
        const fromValue = value.split('::')[0];
        return readyProviders.some(p => p.id === fromValue) ? fromValue : readyProviders[0]?.id ?? '';
    });
    const [providersOpen, setProvidersOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [starred, setStarred] = useState<string[]>(readStarredModels);
    const [pos, setPos] = useState<Pos>({ top: Math.max(FLYOUT_VIEWPORT_MARGIN, anchor.top - GAP - MAX_H), left: anchor.left, maxHeight: MAX_H, openUp: true });

    const mainRef = useRef<HTMLDivElement>(null);
    const providerRef = useRef<HTMLDivElement>(null);
    const sliderRef = useRef<HTMLDivElement>(null);
    const searchRef = useRef<HTMLInputElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const rowRefs = useRef(new Map<string, HTMLButtonElement>());
    const prowRefs = useRef(new Map<string, HTMLButtonElement>());

    const activeProvider = readyProviders.find(p => p.id === activeProviderId) ?? readyProviders[0] ?? null;
    const q = query.trim().toLowerCase();
    const searching = q.length > 0;
    /** The search covers the models of every ready provider, not only the selected one. */
    const rows = useMemo(() => buildRows({
        source: searching ? readyProviders : (activeProvider ? [activeProvider] : []),
        q, searching, starred, disabledValues,
    }), [readyProviders, activeProvider, searching, q, starred, disabledValues]);

    /** Marked models of all providers, at the top. Not during a search, which already puts them first. */
    const starredRows = useMemo<{ picked: MenuRow[]; main: MenuRow[] }>(() => {
        if (searching) return { picked: [], main: [] };
        const all = buildRows({
            source: readyProviders, q: '', searching: false, starred, disabledValues,
        });
        const picked = all.filter(r => r.starred);
        // The pinned group must not double-render a row the main list shows.
        const main = rows.filter(r => !picked.some(p => p.value === r.value));
        return { picked, main };
    }, [readyProviders, rows, searching, starred, disabledValues]);

    // Measured before the first paint, to decide whether it opens up or down. The effect depends on the numbers and not
    // on the object, which can be new on every render and would cause an endless loop.
    const aTop = anchor.top;
    const aBottom = anchor.bottom;
    const aLeft = anchor.left;
    useLayoutEffect(() => {
        // The height it would like to have. The visible height is already limited, so with that it could never grow
        // again.
        const panel = mainRef.current;
        const list = listRef.current;
        const h = panel
            ? panel.getBoundingClientRect().height + (list ? Math.max(0, list.scrollHeight - list.clientHeight) : 0)
            : MAX_H;
        const next = computeUpward({ top: aTop, bottom: aBottom, left: aLeft, right: aLeft }, h);
        setPos(prev => (prev.top === next.top && prev.left === next.left && prev.maxHeight === next.maxHeight && prev.openUp === next.openUp) ? prev : next);
    }, [aTop, aBottom, aLeft, rows.length, starredRows.picked.length, refreshStatus, showEffort, effort]);

    // Focus goes into the menu, and back to the button at the end. The button is still null on the first render, so the
    // newest value is read when closing.
    const returnFocusRef = useRef<HTMLElement | null>(returnFocusTo);
    useEffect(() => { returnFocusRef.current = returnFocusTo; });

    // Only the text of the shortcut. ModelChip registers it, because this menu exists only while it is open.
    const shortcutHint = effortShortcutHint(
        typeof navigator === 'undefined' ? '' : `${navigator.userAgent} ${navigator.platform ?? ''}`,
    );
    useEffect(() => {
        const el = rows.length > 0
            ? rowRefs.current.get(value) ?? rowRefs.current.get(rows[0].value) ?? mainRef.current
            : mainRef.current;
        el?.focus();
        return () => { returnFocusRef.current?.focus(); };
        // Deliberately run on mount only: re-focusing on every row change would
        // fight the roving focus the arrow keys own.
    }, []);

    const close = useCallback((): void => { onClose(); }, [onClose]);

    // The menu stays in place while the page scrolls, so scrolling closes it. Scrolling inside the menu doesn't.
    useEffect(() => {
        const onScroll = (e: Event): void => {
            const t = e.target as Node | null;
            if (t && (mainRef.current?.contains(t) || providerRef.current?.contains(t))) return;
            onClose();
        };
        window.addEventListener('scroll', onScroll, true);
        window.addEventListener('resize', onClose);
        return () => {
            window.removeEventListener('scroll', onScroll, true);
            window.removeEventListener('resize', onClose);
        };
    }, [onClose]);

    const focusRow = (target: string | null): void => {
        if (!target) return;
        rowRefs.current.get(target)?.focus();
    };

    const move = (delta: number): void => {
        if (rows.length === 0) return;
        const current = document.activeElement;
        const idx = rows.findIndex(r => r.value === (current as HTMLButtonElement | null)?.dataset?.rowValue);
        const next = rows[Math.min(Math.max((idx < 0 ? 0 : idx) + delta, 0), rows.length - 1)];
        focusRow(next.value);
    };

    const pick = (v: string): void => { clearRefreshStatus(); onChange(v); close(); };

    const toggleStar = (v: string): void => {
        setStarred(prev => {
            const out = prev.includes(v) ? prev.filter(x => x !== v) : [...prev, v];
            writeStarredModels(out);
            return out;
        });
    };

    const stepEffort = (delta: number): void => {
        if (!onEffortChange) return;
        onEffortChange(effortAtIndex(effortIndexOf(effort) + delta));
    };

    const onMainKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
        // Contain Escape. Unhandled it bubbles to the app-level shortcut that
        // CANCELS A RUNNING ANALYSIS when the trader only meant to close a menu.
        e.stopPropagation();
        if (e.key === 'Escape') {
            if (providersOpen) setProvidersOpen(false);
            else close();
            return;
        }
        if (providersOpen) {
            // Left backs out of the inner panel; the outer list must not scroll
            // out from under it while it is open.
            if (e.key === 'ArrowLeft') { e.preventDefault(); setProvidersOpen(false); }
            return;
        }
        if (e.key === 'ArrowDown') { e.preventDefault(); move(1); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); return; }
        if (e.key === 'Home') { e.preventDefault(); if (rows[0]) focusRow(rows[0].value); return; }
        if (e.key === 'End') { e.preventDefault(); const last = rows[rows.length - 1]; if (last) focusRow(last.value); return; }
        if (e.key === 'ArrowRight') { e.preventDefault(); setProvidersOpen(true); return; }
    };

    const onProviderPanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
        e.stopPropagation();
        if (e.key === 'Escape') { setProvidersOpen(false); return; }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        const ids = readyProviders.map(p => p.id);
        const current = document.activeElement as HTMLButtonElement | null;
        const idx = ids.indexOf(current?.dataset?.prow ?? '');
        const next = ids[Math.min(Math.max((idx < 0 ? 0 : idx) + (e.key === 'ArrowDown' ? 1 : -1), 0), ids.length - 1)];
        prowRefs.current.get(next)?.focus();
    };

    const providerPanelPos = computeProviderPanel(pos);
    const providerPanel = providersOpen && readyProviders.length > 0 ? (
        <div
            ref={providerRef}
            role="menu"
            aria-label="Provider"
            data-testid="model-menu-providers"
            onMouseDownCapture={(e) => e.stopPropagation()}
            onPointerDownCapture={(e) => e.stopPropagation()}
            onKeyDown={onProviderPanelKeyDown}
            style={{ top: providerPanelPos.top, left: providerPanelPos.left, width: PROVIDER_W }}
            className="fixed z-flyout rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated motion-popover-in"
        >
            <div className="custom-scrollbar max-h-64 overflow-y-auto">
                {readyProviders.map(p => (
                    <button key={p.id} type="button" role="menuitemradio" aria-checked={p.id === activeProviderId}
                        data-prow={p.id}
                        ref={el => { if (el) prowRefs.current.set(p.id, el); else prowRefs.current.delete(p.id); }}
                        title={`${p.name} — ${p.apiFormat}`}
                        onClick={() => { setActiveProviderId(p.id); setProvidersOpen(false); mainRef.current?.focus(); }}
                        className="flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800">
                        <Check className={`h-3 w-3 shrink-0 ${p.id === activeProviderId ? 'text-zinc-100' : 'opacity-0'}`} aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate" title={p.name}>{p.name}</span>
                        <span className="shrink-0 font-figure text-ui-2xs tabular-nums text-zinc-500" title={`${p.models.length} models`}>{p.models.length}</span>
                        <span className="shrink-0 rounded-control border border-hairline px-1 text-ui-2xs first-letter:uppercase text-zinc-500" data-testid="model-menu-provider-kind">{providerKindLabel(p)}</span>
                    </button>
                ))}
            </div>
            {onManageProviders && (
                <button type="button" role="menuitem"
                    onClick={() => { onManageProviders(); close(); }}
                    className="mt-1 block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200">
                    Manage providers
                </button>
            )}
        </div>
    ) : null;

    const renderRow = (row: MenuRow): React.ReactNode => (
        <div key={row.value} data-testid={`model-row-${row.value}`}
            className={`flex items-center gap-1 rounded-control py-0.5 pl-1 pr-1.5 transition-colors ${row.disabled ? '' : 'hover:bg-zinc-800'}`}>
            <button type="button" role="menuitemradio" aria-checked={row.value === value}
                data-row-value={row.value}
                ref={el => { if (el) rowRefs.current.set(row.value, el); else rowRefs.current.delete(row.value); }}
                disabled={row.disabled}
                onClick={() => pick(row.value)}
                title={searching ? `${row.label} · ${row.providerName}` : row.label}
                className={`flex min-w-0 flex-1 items-center gap-2 rounded-control px-2 py-2 text-left text-ui-dense ${row.disabled ? 'cursor-not-allowed text-zinc-600' : 'text-zinc-300'}`}>
                <span className="min-w-0 truncate" title={row.label}>{row.label}</span>
                {searching && (
                    <span className="shrink-0 truncate text-ui-2xs text-zinc-600" title={row.providerName}>{row.providerName}</span>
                )}
            </button>
            {row.ctx && (
                <span className="shrink-0 font-figure text-ui-2xs tabular-nums text-zinc-600" title={`${row.ctx} context window`}>{row.ctx}</span>
            )}
            {row.vision && <StatusPill tone="info" kicker className="shrink-0 px-1 py-0 text-ui-2xs opacity-70">Vision</StatusPill>}
            <button type="button" onClick={() => toggleStar(row.value)}
                aria-label={row.starred ? `Unstar ${row.label}` : `Star ${row.label}`}
                aria-pressed={row.starred}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-zinc-600 transition-colors hover:text-zinc-300">
                <StarIcon className={`h-3 w-3 ${row.starred ? 'text-zinc-300' : ''}`} fill={row.starred ? 'currentColor' : 'none'} aria-hidden="true" />
            </button>
            {/* The check mark of the active row */}
            {row.value === value && (
                <Check className="h-3.5 w-3.5 shrink-0 text-zinc-500" aria-hidden="true" />
            )}
        </div>
    );

    const visibleMain = searching ? rows : starredRows.main;
    const effortIdx = effortIndexOf(effort);
    const effortPct = (effortIdx / (EFFORT_CHOICES.length - 1)) * 100;
    return createPortal(
        <>
            {/* Backdrop: a menu you can leave only by picking an item is a trap. */}
            <div className="fixed inset-0 z-flyout" aria-hidden onClick={close} />
            <div
                ref={mainRef}
                role="menu"
                aria-label="Model and thinking effort"
                data-testid="model-menu"
                tabIndex={-1}
                /* The menu is attached to the page itself, so a dialog around it would take a click here as a click
                   outside and close. */
                onMouseDownCapture={(e) => e.stopPropagation()}
                onPointerDownCapture={(e) => e.stopPropagation()}
                onKeyDown={onMainKeyDown}
                style={{ top: pos.top, left: pos.left, width: MAIN_W, maxHeight: pos.maxHeight }}
                className={`fixed z-flyout flex flex-col overflow-hidden rounded-card border border-hairline bg-surface-panel shadow-elevated outline-none ${pos.openUp ? 'motion-popover-in' : 'motion-popover-down'}`}
            >
                <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={providersOpen}
                    data-testid="model-menu-provider-row"
                    onClick={() => setProvidersOpen(v => !v)}
                    title={`${activeProvider?.name ?? 'No provider'} — ${activeProvider?.apiFormat ?? ''}`}
                    className="flex shrink-0 items-center gap-2 border-b border-hairline px-3 py-2.5 text-left transition-colors hover:bg-zinc-800">
                    <Box className="h-4 w-4 shrink-0 text-zinc-400" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-zinc-100" title={activeProvider?.name ?? 'No ready provider'}>{activeProvider?.name ?? 'No ready provider'}</span>
                    {activeProvider && (
                        <span className="shrink-0 font-figure text-ui-2xs tabular-nums text-zinc-500" data-testid="model-menu-provider-count" title={`${activeProvider.models.length} models`}>{activeProvider.models.length}</span>
                    )}
                    {activeProvider && (
                        <span className="shrink-0 rounded-control border border-hairline px-1 text-ui-2xs first-letter:uppercase text-zinc-500">{providerKindLabel(activeProvider)}</span>
                    )}
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-600" aria-hidden="true" />
                </button>

                {/* Title and search in one row, above the part that scrolls. */}
                <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-3 py-2" data-testid="model-menu-search-bar">
                    <span className="shrink-0 text-ui-2xs font-bold text-zinc-600">Models</span>
                    {searching && (
                        <span className="shrink-0 text-ui-2xs tabular-nums text-zinc-500" data-testid="model-menu-count">
                            {rows.length}
                        </span>
                    )}
                    <Search className="h-3.5 w-3.5 shrink-0 text-zinc-600" aria-hidden="true" />
                    <input
                        ref={searchRef}
                        value={query}
                        onChange={ev => { setQuery(ev.target.value); clearRefreshStatus(); }}
                        onKeyDown={e => {
                            e.stopPropagation();
                            const firstPickable = (searching ? rows : [...starredRows.picked, ...starredRows.main]).find(r => !r.disabled);
                            // ArrowDown leaves the box for the first match;
                            // Enter takes the top match without leaving it.
                            if (e.key === 'ArrowDown' && firstPickable) {
                                e.preventDefault();
                                rowRefs.current.get(firstPickable.value)?.focus();
                                return;
                            }
                            if (e.key === 'Enter' && firstPickable) {
                                e.preventDefault();
                                pick(firstPickable.value);
                                return;
                            }
                            // Escape stops searching FIRST; a bare Escape with
                            // no query closes the panel, which is what the
                            // trader pressed it for.
                            if (e.key === 'Escape') {
                                if (query) setQuery('');
                                else close();
                            }
                        }}
                        placeholder="Search models…"
                        aria-label="Search models by name"
                        data-testid="model-picker-search"
                        className="min-w-0 flex-1 border-0 bg-transparent py-0.5 text-left text-ui-dense text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
                    />
                    {query && (
                        <button type="button" data-testid="model-menu-search-clear" aria-label="Clear search"
                            onClick={() => { setQuery(''); searchRef.current?.focus(); }}
                            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200">
                            <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                    )}
                    {onRefreshModels && (
                        <button type="button" data-testid="model-menu-refresh" aria-label="Refresh latest models"
                            title="Refresh latest models"
                            disabled={refreshing} aria-busy={refreshing}
                            onClick={() => { void runRefresh(); }}
                            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 disabled:cursor-wait">
                            <RefreshIcon className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin motion-reduce:animate-none' : ''}`} aria-hidden="true" />
                        </button>
                    )}
                </div>
                {refreshStatus && (
                    <p role="status" data-testid="model-menu-refresh-status"
                        className="shrink-0 border-b border-hairline px-3 py-1.5 text-ui-2xs text-zinc-400 motion-popover-in">
                        {refreshStatus}
                    </p>
                )}

                <div ref={listRef} className="custom-scrollbar min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
                    data-testid={searching ? 'model-picker-results' : 'model-menu-rows'}>
                    {!searching && starredRows.picked.length > 0 && (
                        <div className="pb-1">
                            <p className="ui-kicker px-2 pb-0.5 pt-1">Starred</p>
                            {starredRows.picked.map(renderRow)}
                        </div>
                    )}
                    {visibleMain.map(renderRow)}
                    {visibleMain.length === 0 && starredRows.picked.length === 0 && (
                        <p className="px-2 py-3 text-ui-dense text-zinc-600">
                            {searching
                                ? `No model matches “${query}”.`
                                : (activeProvider ? `No model on ${activeProvider.name}.` : 'No ready provider — add one in Settings.')}
                        </p>
                    )}
                </div>

                {onManageProviders && (
                    <button type="button" role="menuitem" data-testid="model-menu-manage"
                        onClick={() => { onManageProviders(); close(); }}
                        className="flex h-8 shrink-0 items-center border-t border-hairline px-3 text-left text-ui-xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200">
                        Manage providers
                    </button>
                )}

                {showEffort && (
                    <div className="shrink-0 border-t border-hairline px-3 pb-3 pt-2" data-testid="model-menu-effort">
                        <div className="mb-2 flex items-center justify-between gap-2">
                            <span className="flex items-baseline gap-1.5">
                                <span className="text-ui-2xs font-bold text-zinc-600">Effort</span>
                                <span className="text-ui-dense font-medium text-zinc-100">{effortChoiceOf(effort).label}</span>
                            </span>
                            <kbd className="shrink-0 rounded-full border border-hairline bg-surface-panel/50 px-2 py-0.5 text-ui-2xs font-normal tracking-wide text-zinc-400">{shortcutHint}</kbd>
                        </div>
                        {/* The effort slider: six steps. Arrow keys, Home and End work. */}
                        <div
                            ref={sliderRef}
                            role="slider"
                            tabIndex={0}
                            aria-label={`Thinking effort (${shortcutHint})`}
                            aria-valuemin={0}
                            aria-valuemax={EFFORT_CHOICES.length - 1}
                            aria-valuenow={effortIdx}
                            aria-valuetext={effortChoiceOf(effort).label}
                            data-testid="effort-slider"
                            onKeyDown={e => {
                                e.stopPropagation();
                                if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); stepEffort(1); }
                                else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); stepEffort(-1); }
                                else if (e.key === 'Home') { e.preventDefault(); onEffortChange?.(EFFORT_CHOICES[0].id); }
                                else if (e.key === 'End') { e.preventDefault(); onEffortChange?.(EFFORT_CHOICES[EFFORT_CHOICES.length - 1].id); }
                                else if (e.key === 'Escape') { setProvidersOpen(false); close(); }
                            }}
                            className="relative mx-2.5 h-6 rounded-control outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
                        >
                            <div className="pointer-events-none absolute inset-x-0 top-1/2 h-2.5 -translate-y-1/2 rounded-full bg-zinc-800">
                                <div className="h-full rounded-full bg-zinc-600" style={{ width: `${effortPct}%` }} />
                            </div>
                            {EFFORT_CHOICES.map((c) => {
                                const i = effortIndexOf(c.id);
                                return (
                                    <button key={c.id} type="button" tabIndex={-1}
                                        aria-label={c.label} aria-pressed={effortIdx === i}
                                        onClick={() => onEffortChange?.(c.id)}
                                        className="absolute top-1/2 flex h-5 w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full focus:outline-none"
                                        style={{ left: `${(i / (EFFORT_CHOICES.length - 1)) * 100}%` }}>
                                        <span className={`h-1.5 w-1.5 rounded-full ${i <= effortIdx ? 'bg-zinc-400' : 'bg-zinc-700'}`} aria-hidden="true" />
                                    </button>
                                );
                            })}
                            <div className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-zinc-100 shadow-md ring-2 ring-zinc-900"
                                style={{ left: `${effortPct}%` }} aria-hidden="true" />
                        </div>
                    </div>
                )}
            </div>
            {providerPanel}
        </>,
        document.body
    );
};

export default React.memo(ModelMenu);
