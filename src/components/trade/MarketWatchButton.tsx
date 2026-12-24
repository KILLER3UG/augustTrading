/**
 * MarketWatchButton — "keep scanning and tell me": arms the same
 * `market_scan` standing trigger the chat and the agents use, with its
 * defaults, or stops the one that is running.
 */
import React, { useEffect, useState } from 'react';
import { Bell } from '../shared/Icons';
import { Button } from '../ui/Button';
import { createTrigger, listTriggers, removeTrigger, subscribeTriggers } from '../../services/trade/triggerService';
import { describeTriggerCondition, parseTriggerCondition, type StandingTrigger } from '../../services/trade/triggerCore';
import { isBlind } from '../../services/trade/marketWatchCore';

const armed = (): StandingTrigger | undefined => listTriggers().find(t => t.condition.kind === 'market_scan');

const statusOf = ({ state: { scan } }: StandingTrigger): string => {
    if (!scan) return 'First scan running, about 2 minutes';
    const at = new Date(scan.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return isBlind(scan)
        ? `${at}: only ${scan.read} of ${scan.listed} coins answered, result unknown`
        : `${at}: ${scan.found} of ${scan.read} coins passed`;
};

const MarketWatchButton: React.FC = () => {
    const [watch, setWatch] = useState(armed);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => subscribeTriggers(() => setWatch(armed())), []);
    const toggle = (): void => {
        setError(null);
        if (watch) { removeTrigger(watch.id); return; }
        const parsed = parseTriggerCondition({ kind: 'market_scan' });
        const made = parsed.ok
            ? createTrigger({ condition: parsed.condition, instruction: 'Read the best one with the signal procedure and tell me: trade or wait, and why.' })
            : parsed;
        if (!made.ok) setError(made.error);
    };
    return (
        <span className="ml-auto inline-flex min-w-0 items-center gap-2">
            <span className="truncate" data-testid="market-watch-status" role="status">
                {error ?? (watch ? statusOf(watch) : '')}
            </span>
            <Button variant="secondary" type="button" onClick={toggle} data-testid="market-watch-toggle"
                className="shrink-0 whitespace-nowrap"
                title={watch ? `Alerts when ${describeTriggerCondition(watch.condition)}, until ${new Date(watch.expiresAt).toLocaleDateString()}` : 'Scan every crypto USDT perp after each 1h candle and alert me when a setup passes. Your AI model then reads it in the chat.'}>
                <Bell className="h-3 w-3" aria-hidden="true" />
                {watch ? 'Stop watching' : 'Watch and alert me'}
            </Button>
        </span>
    );
};

export default MarketWatchButton;
