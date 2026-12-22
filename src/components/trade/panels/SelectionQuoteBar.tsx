/**
 * SelectionQuoteBar — floating monochrome Quote-to-Reply pill shown over a
 * settled text selection inside the transcript scroller.
 */

import React, { useEffect, useState } from 'react';
import { placeQuoteToolbar, type QuotePlacement } from '../../../utils/selectionQuoteCore';

export interface SelectionQuoteBarProps {
    /** Container element whose text selections trigger the floating Quote pill. */
    containerRef: React.RefObject<HTMLElement | null>;
    /** Called with the trimmed selected text when the trader clicks Quote. */
    onQuote: (selectedText: string) => void;
}

interface ActiveOffer {
    text: string;
    placement: QuotePlacement;
}

const PILL_SIZE = { width: 78, height: 28 };

const SelectionQuoteBar: React.FC<SelectionQuoteBarProps> = ({ containerRef, onQuote }) => {
    const [offer, setOffer] = useState<ActiveOffer | null>(null);

    useEffect(() => {
        const compute = (): void => {
            const container = containerRef.current;
            if (!container || typeof window === 'undefined') {
                setOffer(null);
                return;
            }
            const sel = window.getSelection();
            if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
                setOffer(null);
                return;
            }
            const text = sel.toString().trim();
            if (text.length < 3) {
                setOffer(null);
                return;
            }
            const range = sel.getRangeAt(0);
            if (!container.contains(range.commonAncestorContainer)) {
                setOffer(null);
                return;
            }
            const clientRects = Array.from(range.getClientRects()).filter(r => r.width > 1 && r.height > 1);
            if (clientRects.length === 0) {
                setOffer(null);
                return;
            }
            const vRect = container.getBoundingClientRect();
            const placement = placeQuoteToolbar({
                selectionRects: clientRects.map(r => ({
                    left: r.left,
                    top: r.top,
                    width: r.width,
                    height: r.height,
                })),
                viewport: {
                    left: vRect.left,
                    top: vRect.top,
                    width: vRect.width,
                    height: vRect.height,
                },
                toolbarSize: PILL_SIZE,
            });
            setOffer(placement ? { text, placement } : null);
        };

        const onMouseUp = (): void => { window.setTimeout(compute, 10); };
        const onKeyUp = (): void => { compute(); };
        const onClear = (): void => {
            const sel = window.getSelection();
            if (!sel || sel.isCollapsed) setOffer(null);
        };

        document.addEventListener('mouseup', onMouseUp);
        document.addEventListener('keyup', onKeyUp);
        document.addEventListener('selectionchange', onClear);
        return () => {
            document.removeEventListener('mouseup', onMouseUp);
            document.removeEventListener('keyup', onKeyUp);
            document.removeEventListener('selectionchange', onClear);
        };
    }, [containerRef]);

    if (!offer) return null;

    return (
        <div
            data-testid="selection-quote-bar"
            className="fixed z-shield motion-popover-in"
            style={{ left: `${offer.placement.x}px`, top: `${offer.placement.y}px` }}
        >
            <button
                type="button"
                onMouseDown={ev => ev.preventDefault()}
                onClick={() => {
                    const text = offer.text;
                    window.getSelection()?.removeAllRanges();
                    setOffer(null);
                    onQuote(text);
                }}
                className="flex h-7 min-w-6 items-center gap-1.5 rounded-lg border border-line bg-surface-page px-2.5 text-ui-xs font-medium text-zinc-100 shadow-elevated transition-colors hover:bg-zinc-800"
                aria-label="Quote selected text into composer"
            >
                <span className="font-figure text-zinc-400" aria-hidden="true">&ldquo;</span>
                <span>Quote</span>
            </button>
        </div>
    );
};

export default React.memo(SelectionQuoteBar);
