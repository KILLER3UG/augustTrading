/**
 * A field in Settings to tell August what to change. The text goes to the chat as a normal message, and the model works
 * on it with its usual tools and cards. The chat may not be open yet, so the text is sent and also kept until the chat
 * picks it up.
 */

import React, { useState } from 'react';
import { ArrowUpIcon } from '../shared/Icons';

export const AUGUST_ASK_EVENT = 'august:ask';

let pendingAsk: string | null = null;

/** Take (and clear) the ask a Settings submit parked for the next dock mount. */
export const consumePendingAsk = (): string | null => {
    const v = pendingAsk;
    pendingAsk = null;
    return v;
};

/** Both ways can reach the chat, about 400 ms apart. It must read the text only once. */
let lastDeliveredAsk: { text: string; at: number } | null = null;
const ASK_DEDUPE_MS = 5_000;

export const isAskDelivered = (text: string): boolean =>
    !!lastDeliveredAsk && lastDeliveredAsk.text === text && (Date.now() - lastDeliveredAsk.at) < ASK_DEDUPE_MS;

export const markAskDelivered = (text: string): void => {
    lastDeliveredAsk = { text, at: Date.now() };
};

const deliverAsk = (text: string): void => {
    pendingAsk = text;
    // First open the chat page, which closes Settings, then send the text.
    window.dispatchEvent(new CustomEvent('august:goto-workspace'));
    window.setTimeout(() => {
        window.dispatchEvent(new CustomEvent(AUGUST_ASK_EVENT, { detail: { text } }));
    }, 400);
};

export const TellAugustBar: React.FC<{ onSent?: () => void; busy?: boolean }> = ({ onSent, busy = false }) => {
    const [draft, setDraft] = useState('');
    const submit = (): void => {
        const text = draft.trim();
        if (!text || busy) return;
        deliverAsk(text);
        setDraft('');
        onSent?.();
    };
    return (
        <div
            className="shrink-0 border-t border-hairline bg-surface-page px-4 py-3"
            data-testid="tell-august-bar"
        >
            <div className="flex items-center gap-2 rounded-composer border border-hairline bg-surface-panel py-1 pl-4 pr-1 transition-colors focus-within:border-line">
            <input
                type="text"
                value={draft}
                onChange={e => setDraft(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
                placeholder="Tell August what to change"
                aria-label="Tell August what to change"
                maxLength={500}
                className="h-8 min-w-0 flex-1 bg-transparent text-ui-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
            />
            <button
                type="button"
                onClick={submit}
                disabled={!draft.trim() || busy}
                data-testid="tell-august-ask"
                aria-label="Ask"
                title="Ask August"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-surface-page transition-colors hover:bg-white disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
            >
                <ArrowUpIcon className="h-4 w-4" aria-hidden="true" />
            </button>
            </div>
        </div>
    );
};

export default TellAugustBar;
