/**
 * The table of key levels under an answer, tied to the chart. The switch draws every level, a click pins one, and hovering
 * previews one. The chart does the drawing: this card only sends it the lines.
 *
 * The levels belong to one coin, so another coin on the chart resets the card.
 */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { deriveChartLines, KEY_LEVEL_COLORS, type MessageLevelLines, type ModelKeyLevel } from '../../services/trade/keyLevels';
import { formatDist } from '../../utils/formatters';
import { fmtPrice } from '../../utils/formatters';
import { isLevelArmed } from '../../utils/levelProximity';
import { toneClass } from '../../utils/runStatus';
import Disclosure from '../shared/Disclosure';
import { BellIcon } from '../shared/Icons';
import { armLevelWatch } from '../../services/trade/watchService';

interface KeyLevelsCardProps {
    levels: ModelKeyLevel[];
    /** The coin on the chart now. */
    symbol: string;
    /** Several cards share one layer on the chart. A card may only clear the lines it drew itself. */
    messageId?: string;
    getMark?: () => number | null;
    /** Sends the lines to the chart, or null to clear them. `ownerId` is this card. */
    onChatLevels?: (payload: MessageLevelLines | null, ownerId?: string) => void;
    /** The chat where the desk answers when a price alert fires. */
    sessionId?: string;
}

/** Marks the kind of level, not a gain or a loss. The row's left border uses the chart's own colours for the lines. */
const KIND_TEXT: Record<ModelKeyLevel['kind'], string> = {
    resistance: toneClass('negative'),
    support: toneClass('positive'),
    vwap: 'text-zinc-300',
    level: 'text-zinc-300',
};

const KeyLevelsCard: React.FC<KeyLevelsCardProps> = ({ levels, symbol, messageId, getMark, onChatLevels, sessionId }) => {
    /** Refused means that the price is already past the level. */
    const [alerts, setAlerts] = useState<ReadonlyMap<string, 'armed' | 'refused'>>(() => new Map());
    const armAlert = useCallback((level: ModelKeyLevel): void => {
        const out = armLevelWatch({
            symbol,
            price: level.price,
            liveMark: getMark?.() ?? null,
            note: `Key level ${level.label} @ ${fmtPrice(level.price)} — ${level.context}`.slice(0, 200),
            sid: sessionId,
        });
        if (!out) return;
        setAlerts(prev => new Map(prev).set(level.id, out.result));
    }, [symbol, getMark, sessionId]);
    const [allOn, setAllOn] = useState(false);
    const [pinned, setPinned] = useState<ReadonlySet<string>>(() => new Set());
    const [hoverId, setHoverId] = useState<string | null>(null);

    const lines = deriveChartLines(levels, { allOn, pinned, hoverId });
    const drawing = lines.some(l => l.state !== 'hidden');

    // Sent only on a change. An old card that appears must not clear another card's lines, so null is sent only by a card that
    // was drawing.
    const pushRef = useRef(onChatLevels);
    pushRef.current = onChatLevels;
    // It must stay the same for this card. A random id would leave the lines without an owner.
    const reactId = useId();
    const cardIdRef = useRef<string>(messageId ?? `keylevels-${reactId.replace(/[^a-zA-Z0-9-]/g, '')}`);
    const pushedRef = useRef(false);
    const lastPushedSymbolRef = useRef(symbol);
    const signature = JSON.stringify([symbol, drawing ? lines : null]);
    useEffect(() => {
        // The state still holds the levels of the coin before this one, so clear the lines and do not draw them on the new coin.
        if (lastPushedSymbolRef.current !== symbol) {
            lastPushedSymbolRef.current = symbol;
            if (pushedRef.current) pushRef.current?.(null, cardIdRef.current);
            pushedRef.current = false;
            return;
        }
        if (drawing) {
            pushRef.current?.({ symbol, lines }, cardIdRef.current);
            pushedRef.current = true;
        } else if (pushedRef.current) {
            pushRef.current?.(null, cardIdRef.current);
            pushedRef.current = false;
        }
    }, [signature]);
    useEffect(() => () => { if (pushedRef.current) pushRef.current?.(null, cardIdRef.current); }, []);

    const prevSymbolRef = useRef(symbol);
    useEffect(() => {
        if (prevSymbolRef.current === symbol) return;
        prevSymbolRef.current = symbol;
        setAllOn(false);
        setPinned(new Set());
        setHoverId(null);
    }, [symbol]);

    const mark = getMark?.() ?? null;
    // How many levels are above the last price. The "last" row goes after them.
    const splitAt = useMemo(() => {
        if (mark === null) return -1;
        const i = levels.findIndex(l => l.price <= mark);
        return i === -1 ? levels.length : i;
    }, [levels, mark]);

    const togglePin = useCallback((id: string): void => {
        setPinned(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
        });
    }, []);

    const drawnCount = levels.length - lines.filter(l => l.state === 'hidden').length;

    return (
        <Disclosure
            summary={`Key levels · ${levels.length}`}
            label={`Key levels, ${levels.length} levels, disclosure`}
            testId="key-levels-disclosure"
            className="disclosure-smooth mt-2 overflow-hidden rounded-control border border-hairline bg-white/[0.015]"
            summaryClassName="flex items-center justify-between px-3 py-2 text-ui-xs font-bold first-letter:uppercase text-zinc-400"
            bodyClassName=""
        >
        <div className="overflow-hidden" data-testid="key-levels-card"
            onMouseLeave={() => setHoverId(null)}>
            <div className="flex items-center justify-end px-3 py-1.5">
                <label
                    className="relative flex min-h-6 cursor-pointer items-center gap-1.5 py-0.5 text-ui-xs font-semibold text-zinc-500 transition-colors hover:text-zinc-300"
                    title={allOn ? 'Hide the other levels — pinned lines stay' : 'Draw every level on the chart'}
                >
                    {/* The input covers the label. A hidden 1-pixel input sits far down the page, so focusing it would scroll the whole app
                        out of view. */}
                    <input
                        type="checkbox"
                        className="peer absolute inset-0 h-full w-full cursor-pointer opacity-0"
                        checked={allOn}
                        onChange={ev => setAllOn(ev.target.checked)}
                        aria-label="Draw all key levels on the chart"
                        data-testid="key-levels-chart-toggle"
                    />
                    <span className={`relative inline-block h-3.5 w-6 rounded-full transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-accent/70 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-zinc-950 ${allOn ? 'bg-zinc-200' : 'bg-zinc-700'}`} aria-hidden="true">
                        <span className={`absolute left-0.5 top-0.5 h-2.5 w-2.5 rounded-full transition-[transform,background-color] duration-[150ms] ease-[var(--ease-snappy)] ${allOn ? 'translate-x-2.5 bg-surface-page' : 'bg-zinc-400'}`} />
                    </span>
                    chart
                </label>
            </div>
            <div className="grid grid-cols-[42px_80px_52px_1fr] gap-x-2 border-y border-hairline px-3 py-1 text-ui-2xs font-bold first-letter:uppercase text-zinc-600">
                <span>Level</span><span>Price</span><span>Dist</span><span>Context</span>
            </div>
            <div className="py-0.5">
                {levels.map((l, i) => {
                    const armed = isLevelArmed(l.price, mark);
                    return (
                    <React.Fragment key={l.id}>
                        {i === splitAt && (
                            <div className="my-0.5 flex items-center justify-center gap-2 border-y border-dashed border-hairline bg-white/[0.04] py-1 text-ui-dense text-zinc-300" data-testid="key-levels-last">
                                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-zinc-300" aria-hidden="true" />
                                last <span className="font-figure font-bold tabular-nums">{fmtPrice(mark!)}</span>
                            </div>
                        )}
                        <div className="relative">
                        <button
                            type="button"
                            onClick={() => togglePin(l.id)}
                            onMouseEnter={() => setHoverId(l.id)}
                            data-id={l.id}
                            aria-pressed={pinned.has(l.id)}
                            title={pinned.has(l.id) ? 'Unpin this level' : 'Pin this level — stays drawn with the switch off'}
                            style={{ borderLeftColor: KEY_LEVEL_COLORS[l.kind] }}
                            data-armed={armed ? 'true' : undefined}
                            className={`grid w-full grid-cols-[42px_80px_52px_1fr] items-center gap-x-2 border-l-[3px] py-1.5 pl-3 pr-9 text-left transition-colors hover:bg-white/[0.04] ${pinned.has(l.id) || armed ? 'bg-white/[0.05]' : ''}`}
                        >
                            <span className={`flex items-center gap-1 text-ui-dense font-bold ${KIND_TEXT[l.kind]}`}>
                                {l.label}
                                {pinned.has(l.id) && <span className="text-zinc-300" aria-hidden="true">⌖</span>}
                                {/* The price is close to this level. */}
                                {armed && <span className="beacon is-once text-zinc-200" title="Price is at this level" data-testid="key-level-armed" />}
                            </span>
                            <span className="font-figure text-ui-dense tabular-nums text-zinc-200">{fmtPrice(l.price)}</span>
                            <span className={`font-figure text-ui-2xs tabular-nums ${KIND_TEXT[l.kind]}`}>{formatDist(l.price, mark)}</span>
                            <span className="line-clamp-2 text-ui-dense leading-4 text-zinc-400" title={l.context}>{l.context}</span>
                        </button>
                        {/* When the price reaches the level, the desk answers in this chat. */}
                        <button
                            type="button"
                            onClick={() => armAlert(l)}
                            disabled={alerts.get(l.id) === 'armed'}
                            aria-label={alerts.get(l.id) === 'armed'
                                ? `Alert armed at ${fmtPrice(l.price)}`
                                : `Alert me when price reaches ${l.label} ${fmtPrice(l.price)}`}
                            title={alerts.get(l.id) === 'armed'
                                ? 'Alert armed — the desk wakes here when price reaches this level'
                                : alerts.get(l.id) === 'refused'
                                    ? 'Price is already through this level — nothing to wait for'
                                    : 'Alert me when price reaches this level'}
                            data-testid="key-level-alert"
                            data-alert={alerts.get(l.id)}
                            className={`absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-control transition-colors hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 disabled:cursor-default disabled:hover:bg-transparent ${alerts.get(l.id) === 'armed' ? 'text-zinc-100' : alerts.get(l.id) === 'refused' ? 'text-zinc-600' : 'text-zinc-500'}`}
                        >
                            <BellIcon className={`h-3.5 w-3.5 ${alerts.get(l.id) === 'armed' ? 'motion-settle' : ''}`} aria-hidden="true" />
                        </button>
                        </div>
                    </React.Fragment>
                    );
                })}
            </div>
            <div className="border-t border-hairline px-3 py-1.5 text-ui-xs text-zinc-600">
                hover = preview on chart · click = pin / unpin · bell = alert
                {drawing && <span className="ml-2 text-zinc-400">· {drawnCount} drawn</span>}
            </div>
        </div>
        </Disclosure>
    );
};

export default React.memo(KeyLevelsCard);
