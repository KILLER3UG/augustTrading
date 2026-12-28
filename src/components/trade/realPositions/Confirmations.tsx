import type { FC, ReactNode } from 'react';
import { EXCHANGE_VENUES } from '../../../services/exchange/exchangeVenues';
import { TONE, toneClass } from '../../../utils/runStatus';
import { display } from '../../../utils/symbol';
import { Button } from '../../ui/Button';
import { fmtUsd } from './fmtUsd';
import type { PendingCancel, PendingClose } from './useRealPositions';

/** Red on a real account, so that it is never taken for a demo one. */
const Question: FC<{ isLive: boolean; text: ReactNode; children: ReactNode }> = ({ isLive, text, children }) => (
    <div className={`flex flex-wrap items-center justify-between gap-2 rounded-control border px-2.5 py-2 ${isLive ? TONE.negative.border : 'border-hairline'} bg-surface-panel`}>
        <span className={`font-figure ${isLive ? TONE.negative.text : 'text-zinc-200'}`}>{text}</span>
        <div className="flex items-center gap-1.5">{children}</div>
    </div>
);

interface AnswerProps {
    isBusy: boolean;
    onConfirm: () => void;
    onDismiss: () => void;
}

/** The second step of closing a position. Only this button sends the order. */
export const ConfirmClose: FC<AnswerProps & { pending: PendingClose }> = ({ pending: { label, preview }, isBusy, onConfirm, onDismiss }) => {
    const isLive = preview.mode === 'live';
    return (
        <Question
            isLive={isLive}
            text={<>Confirm {label} on {EXCHANGE_VENUES[preview.venue].shortName} ({preview.mode.toUpperCase()}) · ~{fmtUsd(preview.estimatedNotionalUsd)}</>}
        >
            <button
                type="button"
                disabled={isBusy}
                onClick={onConfirm}
                className={`h-7 rounded-control px-2.5 text-ui-xs font-semibold transition-colors disabled:opacity-50 ${isLive ? `${toneClass('negative', 'surface')} ${toneClass('negative')} border ${TONE.negative.border}` : 'bg-zinc-100 text-zinc-950 hover:bg-zinc-200'}`}
            >
                Confirm {isLive ? 'LIVE ' : ''}close
            </button>
            <Button onClick={onDismiss} disabled={isBusy}>Cancel</Button>
        </Question>
    );
};

export const ConfirmCancel: FC<AnswerProps & { pending: PendingCancel }> = ({ pending: { connection, order }, isBusy, onConfirm, onDismiss }) => (
    <Question
        isLive={connection.mode === 'live'}
        text={<>Cancel open {order.side} order #{order.orderId} on {display(order.symbol)} ({EXCHANGE_VENUES[connection.venue].shortName} {connection.mode.toUpperCase()})?</>}
    >
        <Button onClick={onConfirm} disabled={isBusy}>Confirm cancel</Button>
        <Button onClick={onDismiss} disabled={isBusy}>Keep</Button>
    </Question>
);
