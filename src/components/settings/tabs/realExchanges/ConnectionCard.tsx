import type { FC, ReactNode } from 'react';
import { EXCHANGE_VENUES } from '../../../../services/exchange/exchangeVenues';
import type { ExchangeConnectionMeta } from '../../../../types/exchange';
import { TONE, toneClass } from '../../../../utils/runStatus';
import { ToggleSwitch } from '../../../shared/ToggleSwitch';
import { SettingsButton } from '../shared';

interface ConnectionCardProps {
    connection: ExchangeConnectionMeta;
    isBusy: boolean;
    onToggle: () => void;
    onTest: () => void;
    onRemove: () => void;
    /** The account, once it was synced. */
    children: ReactNode;
}

/** One connected exchange. Only the last four characters of the key are known here. */
const ConnectionCard: FC<ConnectionCardProps> = ({ connection, isBusy, onToggle, onTest, onRemove, children }) => (
    <div className="rounded-bubble border border-hairline bg-surface-page p-3.5 space-y-3" data-testid={`exchange-conn-${connection.id}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
                <div className="flex items-center gap-2">
                    <span className="text-ui-sm font-semibold text-zinc-100">{connection.label}</span>
                    <span className={`rounded-control border px-1.5 py-0.5 font-figure text-ui-2xs ${connection.mode === 'live' ? `${TONE.negative.softBorder} ${toneClass('negative', 'softText')}` : 'border-hairline text-zinc-400'}`}>
                        {connection.mode === 'live' ? 'LIVE' : 'DEMO'}
                    </span>
                    <span className="font-figure text-ui-2xs text-zinc-500">••••{connection.apiKeyLast4}</span>
                </div>
                <p className="mt-0.5 font-figure text-ui-2xs text-zinc-500">
                    {EXCHANGE_VENUES[connection.venue].shortName} · caps: {connection.maxRiskPct}% risk · {connection.maxLeverage}x · ${connection.maxNotionalUsd.toLocaleString('en-US')} notional
                </p>
            </div>
            <div className="flex items-center gap-2">
                <ToggleSwitch checked={connection.enabled} onChange={onToggle} label={`Toggle ${connection.label}`} />
                <SettingsButton disabled={isBusy} onClick={onTest}>
                    {isBusy ? 'Checking…' : 'Test & sync'}
                </SettingsButton>
                <SettingsButton tone="danger" disabled={isBusy} onClick={onRemove}>
                    Remove
                </SettingsButton>
            </div>
        </div>
        {children}
    </div>
);

export default ConnectionCard;
