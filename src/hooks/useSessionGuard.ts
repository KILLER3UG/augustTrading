/**
 * Whether the session guard allows a trade now. It updates when the settings or the trades change. The plan card and
 * the code that writes the trade use the same answer.
 */

import { useEffect, useMemo, useState } from 'react';
import type { LoggedTrade } from '../types';
import { assessSession, applyDailyStanddownLatch, guardEnforcement, type GuardEnforcement } from '../services/validation/SessionGuardService';
import { getHarnessSettings, getSessionGuardConfig, subscribeHarnessSettings, type HarnessSettings } from '../utils/harnessSettings';

export const useSessionGuardVerdict = (trades: LoggedTrade[] | undefined): GuardEnforcement => {
    // The store calls back. `getHarnessSettings` returns a new object each time, so a snapshot hook would never end.
    const [settings, setSettings] = useState<HarnessSettings>(getHarnessSettings);
    useEffect(() => subscribeHarnessSettings(setSettings), []);
    // It also depends on the time: the day changes at 00:00 UTC, and a pause ends. So look again every minute. Before a
    // trade is written it is checked once more.
    const [clockTick, setClockTick] = useState(0);
    useEffect(() => {
        const t = setInterval(() => setClockTick(v => v + 1), 60_000);
        return () => clearInterval(t);
    }, []);
    return useMemo(
        () => {
            const config = getSessionGuardConfig();
            // Once the daily loss limit is reached, it stays so for the UTC day. A smaller risk per trade doesn't lift
            // it, only a higher limit does.
            const verdict = applyDailyStanddownLatch(
                assessSession(trades ?? [], settings.equityUsd, config),
                config,
            );
            return guardEnforcement(verdict);
        },
        [trades, settings, clockTick],
    );
};
