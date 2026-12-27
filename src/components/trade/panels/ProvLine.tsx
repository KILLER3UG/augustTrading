/** The line under an answer: model, thinking level and age. It follows a shared clock, or the age would stand still in a chat
 *  that does not render. */
import React, { useSyncExternalStore } from 'react';

import { subscribeSharedTicker } from '../../../hooks/useSharedTicker';
import type { LiveEntry } from '../../../services/trade/chatStore';
import { ageMinutes } from '../../../utils/relativeTime';
import { formatAssistantFooterMeta } from '../../../utils/uiFormatting';
import { effortChoiceOf } from '../../shared/effortScale';

/** Built again only when the age in minutes changes. */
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
