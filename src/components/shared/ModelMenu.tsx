/**
 * One menu for the provider, the model and the thinking effort. They belong together, because the effort means
 * different things per model; "low" turns thinking off on GLM and DeepSeek. The menu opens upwards from the composer,
 * and the list of providers to the right, or to the left when there is no room.
 */
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ProviderConfig, RefreshModelsFn } from '../../types/provider';
import { isProviderReady, readStarredModels, writeStarredModels } from '../../utils/providerUtils';
import type { EffortChoice } from './effortScale';
import { EffortSlider } from './modelMenu/EffortSlider';
import { ProviderRow, SearchBar } from './modelMenu/MenuHeader';
import {
    firstMenuPosition,
    MENU_MAX_HEIGHT,
    MENU_WIDTH,
    placeMenu,
    placeProviderPanel,
    type MenuPosition,
    type ModelMenuAnchor,
} from './modelMenu/menuPosition';
import { ModelRowButton } from './modelMenu/ModelRowButton';
import { buildModelRows, type ModelRow } from './modelMenu/modelRows';
import { ProviderPanel } from './modelMenu/ProviderPanel';
import { useModelRefresh } from './modelMenu/useModelRefresh';

interface ModelMenuProps {
    providers: ProviderConfig[];
    /** `"<provider>::<model>"` */
    value: string;
    onChange: (value: string) => void;
    /** Missing for a bot: it answers with its own settings, so the effort isn't shown. */
    effort?: EffortChoice;
    onEffortChange?: (id: EffortChoice) => void;
    showEffort?: boolean;
    /** Models that can't be picked, such as those already in a comparison. */
    disabledValues?: ReadonlySet<string>;
    onManageProviders?: () => void;
    /** Asks the providers for their newest models. Left out, there is no Refresh button. */
    onRefreshModels?: RefreshModelsFn;
    anchor: ModelMenuAnchor;
    onClose: () => void;
    /** Gets the focus when the menu closes. Without it the keyboard would have to start at the top of the page. */
    returnFocusTo?: HTMLElement | null;
}

const samePosition = (a: MenuPosition, b: MenuPosition): boolean =>
    a.top === b.top && a.left === b.left && a.maxHeight === b.maxHeight && a.openUp === b.openUp;

// The menu is attached to the page itself, so a dialog around it would take a click here as a click outside and close.
const keepDialogOpen = {
    onMouseDownCapture: (e: React.SyntheticEvent) => e.stopPropagation(),
    onPointerDownCapture: (e: React.SyntheticEvent) => e.stopPropagation(),
};

const ModelMenu: React.FC<ModelMenuProps> = ({
    providers, value, onChange, effort = 'auto', onEffortChange, showEffort = true, disabledValues,
    onManageProviders, onRefreshModels, anchor, onClose, returnFocusTo,
}) => {
    const { refreshing, status: refreshStatus, clearStatus, refresh } = useModelRefresh(onRefreshModels);
    const readyProviders = useMemo(() => providers.filter(isProviderReady), [providers]);
    const [activeProviderId, setActiveProviderId] = useState<string>(() => {
        const fromValue = value.split('::')[0];
        return readyProviders.some(p => p.id === fromValue) ? fromValue : readyProviders[0]?.id ?? '';
    });
    const [providersOpen, setProvidersOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [starred, setStarred] = useState<string[]>(readStarredModels);
    const [position, setPosition] = useState(() => firstMenuPosition(anchor));

    const menuRef = useRef<HTMLDivElement>(null);
    const providerPanelRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const rowRefs = useRef(new Map<string, HTMLButtonElement>());

    const activeProvider = readyProviders.find(p => p.id === activeProviderId) ?? readyProviders[0] ?? null;
    const search = query.trim().toLowerCase();
    const searching = search.length > 0;

    /** A search covers the models of every ready provider, not only the selected one. */
    const rows = useMemo(() => buildModelRows(
        searching ? readyProviders : (activeProvider ? [activeProvider] : []),
        { starred, disabledValues, search },
    ), [readyProviders, activeProvider, searching, search, starred, disabledValues]);

    /** The starred models of all providers, shown at the top. A search already puts them first. */
    const pinned = useMemo<ModelRow[]>(
        () => (searching ? [] : buildModelRows(readyProviders, { starred, disabledValues }).filter(r => r.starred)),
        [readyProviders, searching, starred, disabledValues],
    );
    const unpinned = useMemo(() => rows.filter(r => !pinned.some(p => p.value === r.value)), [rows, pinned]);

    // Measured before the first paint, to decide whether it opens up or down. The effect depends on the numbers and not
    // on the object, which can be new on every render and would cause an endless loop.
    const { top: anchorTop, bottom: anchorBottom, left: anchorLeft } = anchor;
    useLayoutEffect(() => {
        // The height it would like to have. The visible height is already limited, so with that it could never grow
        // again.
        const menu = menuRef.current;
        const list = listRef.current;
        const hidden = list ? Math.max(0, list.scrollHeight - list.clientHeight) : 0;
        const wanted = menu ? menu.getBoundingClientRect().height + hidden : MENU_MAX_HEIGHT;
        const next = placeMenu({ top: anchorTop, bottom: anchorBottom, left: anchorLeft }, wanted);
        setPosition(prev => (samePosition(prev, next) ? prev : next));
    }, [anchorTop, anchorBottom, anchorLeft, rows.length, pinned.length, refreshStatus, showEffort, effort]);

    // Focus goes into the menu, and back to the button at the end. The button is still null on the first render, so the
    // newest value is read when closing.
    const returnFocusRef = useRef<HTMLElement | null>(returnFocusTo);
    useEffect(() => { returnFocusRef.current = returnFocusTo; });
    useEffect(() => {
        const firstRow = rows.length > 0
            ? rowRefs.current.get(value) ?? rowRefs.current.get(rows[0].value)
            : undefined;
        (firstRow ?? menuRef.current)?.focus();
        return () => { returnFocusRef.current?.focus(); };
        // Only once. Later the arrow keys move the focus.
    }, []);

    // The menu stays in place while the page scrolls, so scrolling closes it. Scrolling inside the menu doesn't.
    useEffect(() => {
        const onScroll = (e: Event): void => {
            const target = e.target as Node | null;
            if (target && (menuRef.current?.contains(target) || providerPanelRef.current?.contains(target))) return;
            onClose();
        };
        window.addEventListener('scroll', onScroll, true);
        window.addEventListener('resize', onClose);
        return () => {
            window.removeEventListener('scroll', onScroll, true);
            window.removeEventListener('resize', onClose);
        };
    }, [onClose]);

    const focusRow = (row: ModelRow | undefined): void => {
        if (row) rowRefs.current.get(row.value)?.focus();
    };

    const moveFocus = (delta: number): void => {
        const focused = (document.activeElement as HTMLButtonElement | null)?.dataset?.rowValue;
        const index = Math.max(rows.findIndex(r => r.value === focused), 0);
        focusRow(rows[Math.min(Math.max(index + delta, 0), rows.length - 1)]);
    };

    const pick = (picked: string): void => {
        clearStatus();
        onChange(picked);
        onClose();
    };

    const toggleStar = (model: string): void => {
        setStarred(prev => {
            const next = prev.includes(model) ? prev.filter(x => x !== model) : [...prev, model];
            writeStarredModels(next);
            return next;
        });
    };

    const manageProviders = onManageProviders && ((): void => {
        onManageProviders();
        onClose();
    });

    const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
        // Without this, Escape would also reach the app, where it cancels a running analysis.
        e.stopPropagation();
        if (e.key === 'Escape') {
            if (providersOpen) setProvidersOpen(false);
            else onClose();
            return;
        }
        const action = providersOpen
            // The list stays where it is while the providers are open.
            ? { ArrowLeft: () => setProvidersOpen(false) }[e.key]
            : {
                ArrowDown: () => moveFocus(1),
                ArrowUp: () => moveFocus(-1),
                Home: () => focusRow(rows[0]),
                End: () => focusRow(rows[rows.length - 1]),
                ArrowRight: () => setProvidersOpen(true),
            }[e.key];
        if (!action) return;
        e.preventDefault();
        action();
    };

    const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
        e.stopPropagation();
        const firstPickable = [...pinned, ...unpinned].find(r => !r.disabled);
        if (e.key === 'ArrowDown' && firstPickable) {
            e.preventDefault();
            focusRow(firstPickable);
        } else if (e.key === 'Enter' && firstPickable) {
            e.preventDefault();
            pick(firstPickable.value);
        } else if (e.key === 'Escape') {
            // The first Escape empties the search, the next one closes the menu.
            if (query) setQuery('');
            else onClose();
        }
    };

    const renderRow = (row: ModelRow): React.ReactNode => (
        <ModelRowButton
            key={row.value}
            row={row}
            selected={row.value === value}
            showProvider={searching}
            buttonRef={el => { if (el) rowRefs.current.set(row.value, el); else rowRefs.current.delete(row.value); }}
            onPick={() => pick(row.value)}
            onToggleStar={() => toggleStar(row.value)}
        />
    );

    return createPortal(
        <>
            {/* A click anywhere else closes the menu. */}
            <div className="fixed inset-0 z-flyout" aria-hidden onClick={onClose} />
            <div
                ref={menuRef}
                role="menu"
                aria-label="Model and thinking effort"
                data-testid="model-menu"
                tabIndex={-1}
                {...keepDialogOpen}
                onKeyDown={onMenuKeyDown}
                style={{ top: position.top, left: position.left, width: MENU_WIDTH, maxHeight: position.maxHeight }}
                className={`fixed z-flyout flex flex-col overflow-hidden rounded-card border border-hairline bg-surface-panel shadow-elevated outline-none ${position.openUp ? 'motion-popover-in' : 'motion-popover-down'}`}
            >
                <ProviderRow provider={activeProvider} open={providersOpen} onToggle={() => setProvidersOpen(v => !v)} />
                <SearchBar
                    query={query}
                    matchCount={searching ? rows.length : null}
                    onQueryChange={next => { setQuery(next); clearStatus(); }}
                    onClear={() => setQuery('')}
                    onKeyDown={onSearchKeyDown}
                    canRefresh={Boolean(onRefreshModels)}
                    refreshing={refreshing}
                    refresh={refresh}
                />
                {refreshStatus && (
                    <p role="status" data-testid="model-menu-refresh-status"
                        className="shrink-0 border-b border-hairline px-3 py-1.5 text-ui-2xs text-zinc-400 motion-popover-in">
                        {refreshStatus}
                    </p>
                )}

                <div ref={listRef} className="custom-scrollbar min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
                    data-testid={searching ? 'model-picker-results' : 'model-menu-rows'}>
                    {pinned.length > 0 && (
                        <div className="pb-1">
                            <p className="ui-kicker px-2 pb-0.5 pt-1">Starred</p>
                            {pinned.map(renderRow)}
                        </div>
                    )}
                    {unpinned.map(renderRow)}
                    {pinned.length === 0 && unpinned.length === 0 && (
                        <p className="px-2 py-3 text-ui-dense text-zinc-600">
                            {searching
                                ? `No model matches “${query}”.`
                                : (activeProvider ? `No model on ${activeProvider.name}.` : 'No ready provider — add one in Settings.')}
                        </p>
                    )}
                </div>

                {manageProviders && (
                    <button type="button" role="menuitem" data-testid="model-menu-manage"
                        onClick={manageProviders}
                        className="flex h-8 shrink-0 items-center border-t border-hairline px-3 text-left text-ui-xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200">
                        Manage providers
                    </button>
                )}

                {showEffort && <EffortSlider effort={effort} onChange={onEffortChange} onClose={onClose} />}
            </div>
            {providersOpen && readyProviders.length > 0 && (
                <ProviderPanel
                    panelRef={providerPanelRef}
                    position={placeProviderPanel(position)}
                    providers={readyProviders}
                    activeId={activeProviderId}
                    onPick={id => {
                        setActiveProviderId(id);
                        setProvidersOpen(false);
                        menuRef.current?.focus();
                    }}
                    onManageProviders={manageProviders}
                    onClose={() => setProvidersOpen(false)}
                />
            )}
        </>,
        document.body
    );
};

export default React.memo(ModelMenu);
