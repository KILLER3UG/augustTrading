/**
 * The quiet line under an answer: model short name, thinking tier, relative
 * time. CODE-CALCULATED only, never an invented number.
 *
 * It follows the ONE shared clock. A chat nobody touches does not render, so a
 * line worked out only when its row renders stays at `7h ago` all day.
 */
import React, { useSyncExternalStore } from 'react';

import { subscribeSharedTicker } from '../../../hooks/useSharedTicker';
import type { LiveEntry } from '../../../services/trade/chatStore';
import { ageMinutes } from '../../../utils/relativeTime';
import { formatAssistantFooterMeta } from '../../../utils/uiFormatting';
import { effortChoiceOf } from '../../shared/effortScale';

/** Cached per entry, by the ROUNDED age in minutes: the number the label
 *  prints. The clock asks every second; the string is built once a minute. */
const cache = new WeakMap<LiveEntry, { mins: number; line: string | null }>();
const provLine = (e: LiveEntry): string | null => {
    const mins = e.at ? Math.max(0, Math.round(ageMinutes(e.at))) : -1;
    const hit = cache.get(e);
    if (hit && hit.mins === mins) return hit.line;
    const effortLabel = e.effort ? effortChoiceOf(e.effort).label : undefined;
    const line = formatAssistantFooterMeta({ speaker: e.speaker, effortLabel, at: e.at });
    cache.set(e, { mins, line });
    return line;
};

export const ProvLine: React.FC<{ entry: LiveEntry }> = ({ entry }) => {
    const read = (): string | null => provLine(entry);
    const line = useSyncExternalStore(subscribeSharedTicker, read, read);
    return line ? (
        <span className="ml-1 font-figure text-ui-2xs tabular-nums text-zinc-600" data-testid="prov-line">{line}</span>
    ) : null;
};
