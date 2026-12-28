import type { FC } from 'react';
import { EXCHANGE_VENUES } from '../../../../services/exchange/exchangeVenues';
import type { RealOrderPreview } from '../../../../types/exchange';
import { TONE } from '../../../../utils/runStatus';
import { SettingsButton } from '../shared';
import { fmtUsd } from './fmtUsd';

interface CloseConfirmProps {
    preview: RealOrderPreview;
    isBusy: boolean;
    onConfirm: () => void;
    onCancel: () => void;
}

/** The second step of closing a real position. Only this button sends the order. */
const CloseConfirm: FC<CloseConfirmProps> = ({ preview, isBusy, onConfirm, onCancel }) => (
    <div className={`rounded-bubble border ${TONE.negative.softBorder} ${TONE.negative.faintSurface} p-3 space-y-2`} data-testid="exchange-close-confirm">
        <p className="text-ui-xs font-semibold text-zinc-100">
            Confirm reduce-only close — {preview.mode.toUpperCase()} · {EXCHANGE_VENUES[preview.venue].shortName}
        </p>
        <p className="font-figure text-ui-xs text-zinc-300">
            {preview.side.toUpperCase()} {preview.quantity} {preview.symbol} (Market, reduce-only) · est. {fmtUsd(preview.estimatedNotionalUsd)}
        </p>
        <div className="flex items-center gap-2">
            <SettingsButton tone="danger" disabled={isBusy} onClick={onConfirm}>
                {isBusy ? 'Closing…' : 'Confirm & close position'}
            </SettingsButton>
            <SettingsButton disabled={isBusy} onClick={onCancel}>
                Cancel
            </SettingsButton>
        </div>
    </div>
);

export default CloseConfirm;
