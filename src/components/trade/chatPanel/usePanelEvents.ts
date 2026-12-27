/** Window events that let other screens talk to the chat panel. */

import { useEffect } from 'react';
import type React from 'react';
import type { Attachment, SendOptions } from '../../../hooks/useChatAttachments';
import * as chatStore from '../../../services/trade/chatStore';
import { AUGUST_ASK_EVENT, consumePendingAsk, isAskDelivered, markAskDelivered } from '../../settings/TellAugustBar';

type Send = (raw: string, retryOf?: string, opts?: SendOptions) => Promise<void>;

/** Requests from the Journal, the watchlist, the plan library and Settings. Each asks August for a card, and
 *  only the card changes anything. Ignored while an answer is running. */
export const useDeskRequests = (send: Send, busy: boolean, ready: boolean): void => {
    /** The Journal's stats button. The numbers come from the desk tool, not from the Journal. */
    useEffect(() => {
        const onDeskStats = (): void => {
            if (busy || !ready) return;
            void send('Show my setup stats: win rate with the Wilson 95% CI, per-playbook attribution, and the recent trade log rows.');
        };
        window.addEventListener('august:desk-stats', onDeskStats);
        return () => window.removeEventListener('august:desk-stats', onDeskStats);
    }, [send, busy, ready]);
    useEffect(() => {
        const onDeskCorrect = (ev: Event): void => {
            if (busy || !ready) return;
            const detail = (ev as CustomEvent<{ tradeId?: string; symbol?: string; at?: string | number }>).detail ?? {};
            const when = detail.at ? new Date(detail.at as string | number).toISOString().slice(0, 16) : 'the logged time';
            void send(`Propose the settlement correction for the ${detail.symbol ?? 'logged'} trade recorded around ${when} (id ${detail.tradeId ?? 'unknown'}) — read the tape and my note, then propose the correction (or the void) through your card.`);
        };
        const onDeskSettle = (ev: Event): void => {
            if (busy || !ready) return;
            const detail = (ev as CustomEvent<{ messageId?: string }>).detail ?? {};
            void send(`Settle the watched signal (message ${detail.messageId ?? 'unknown'}): read the tape since it fired, decide the outcome, and propose it through your settlement card.`);
        };
        const onDeskStrategy = (ev: Event): void => {
            if (busy || !ready) return;
            const detail = (ev as CustomEvent<{ name?: string; action?: 'activate' | 'retire' }>).detail ?? {};
            void send(`Propose ${detail.action === 'retire' ? 'retiring' : 'activating'} my "${detail.name ?? 'trade plan'}" plan through your activation card.`);
        };
        const onDeskSetting = (ev: Event): void => {
            if (busy || !ready) return;
            const detail = (ev as CustomEvent<{ target?: string; label?: string; next?: boolean }>).detail ?? {};
            void send(`Propose toggling ${detail.label ?? detail.target ?? 'an AI setting'} ${detail.next ? 'ON' : 'OFF'} via your setting confirmation card.`);
        };
        const onAugustAsk = (ev: Event): void => {
            if (busy || !ready) return;
            const text = (ev as CustomEvent<{ text?: string }>).detail?.text?.trim();
            if (!text) return;
            // The text is also parked for a panel that opens late. Take it, so it is sent once.
            consumePendingAsk();
            if (isAskDelivered(text)) return;
            markAskDelivered(text);
            void send(text);
        };
        // Opened after the event was sent: use the parked text.
        const parkedAsk = consumePendingAsk();
        if (parkedAsk && !isAskDelivered(parkedAsk)) {
            markAskDelivered(parkedAsk);
            void send(parkedAsk);
        }
        window.addEventListener('august:desk-correct', onDeskCorrect);
        window.addEventListener('august:desk-settle', onDeskSettle);
        window.addEventListener('august:desk-strategy', onDeskStrategy);
        window.addEventListener('august:desk-setting', onDeskSetting);
        window.addEventListener(AUGUST_ASK_EVENT, onAugustAsk);
        return () => {
            window.removeEventListener('august:desk-correct', onDeskCorrect);
            window.removeEventListener('august:desk-settle', onDeskSettle);
            window.removeEventListener('august:desk-strategy', onDeskStrategy);
            window.removeEventListener('august:desk-setting', onDeskSetting);
            window.removeEventListener(AUGUST_ASK_EVENT, onAugustAsk);
        };
    }, [send, busy, ready]);
};

interface ComposerEventInputs {
    send: Send;
    setDraft: React.Dispatch<React.SetStateAction<string>>;
    addAttachment: (attachment: Omit<Attachment, 'id'>) => void;
    composerRef: React.RefObject<HTMLTextAreaElement | null>;
    symbol: string;
    interval: string;
    paneVisible: boolean;
}

/** Commands, text and pictures sent to the message box from elsewhere. */
export const useComposerEvents = ({
    send, setDraft, addAttachment, composerRef, symbol, interval, paneVisible,
}: ComposerEventInputs): void => {
    useEffect(() => {
        const focusComposer = (): void => { window.setTimeout(() => composerRef.current?.focus(), 0); };
        const queued = chatStore.consumePendingSlashCommand();
        if (queued) void send(queued);
        const onRunSlash = (ev: Event): void => {
            const cmd = chatStore.consumePendingSlashCommand()
                ?? (ev as CustomEvent<{ command?: string }>).detail?.command;
            if (cmd) void send(cmd);
        };
        const onFloatingSend = (ev: Event): void => {
            const text = (ev as CustomEvent<{ text?: string }>).detail?.text;
            if (text && text.trim()) void send(text.trim());
        };
        const onComposerInject = (ev: Event): void => {
            if (!paneVisible) return;
            const detail = (ev as CustomEvent<{ text?: string; focus?: boolean }>).detail;
            if (!detail?.text) return;
            const snippet = detail.text.trim();
            if (!snippet) return;
            setDraft(prev => (prev.trim() ? `${prev.trim()} ${snippet} ` : `${snippet} `));
            if (detail.focus !== false) {
                focusComposer();
            }
        };
        const onAttachPng = (ev: Event): void => {
            const dataUrl = (ev as CustomEvent<{ dataUrl?: string; name?: string }>).detail?.dataUrl;
            if (!dataUrl) return;
            addAttachment({
                kind: 'image',
                name: `${symbol}-${interval}.png`,
                payload: dataUrl,
            });
            focusComposer();
        };
        window.addEventListener('august:run-slash', onRunSlash);
        window.addEventListener('august:floating-send', onFloatingSend);
        window.addEventListener('august:composer-inject', onComposerInject);
        window.addEventListener('august:composer-attach-png', onAttachPng);
        return () => {
            window.removeEventListener('august:run-slash', onRunSlash);
            window.removeEventListener('august:floating-send', onFloatingSend);
            window.removeEventListener('august:composer-inject', onComposerInject);
            window.removeEventListener('august:composer-attach-png', onAttachPng);
        };
    }, [send, addAttachment, symbol, interval, paneVisible, setDraft, composerRef]);
};
