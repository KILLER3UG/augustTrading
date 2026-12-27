import React, { useMemo } from 'react';
import { readToolPayload } from '../../../services/trade/toolPayloadStore';

/** An action of the model that August paused. */
export interface HeldIntercept {
    /** The tool, such as `emit_signal`. */
    action: string;
    /** Paused by a rule of the trader, or by the record of past calls. */
    kind: 'rule' | 'recall';
    reason: string;
}

/** Reads the text that `deskTools/guards` writes, so it can only name a reason that the guard gave. */
export const heldInterceptFrom = (text: string | null | undefined): HeldIntercept | null => {
    const body = (text ?? '').trim();
    const head = /^HELD\s+—\s+(\S+?)\s+was NOT executed/.exec(body);
    if (!head) return null;
    const action = head[1];
    const rule = /The trader's standing rules?:\s*([^\n]+?)(?:\.\s+Run\s|\n|$)/.exec(body);
    if (rule) return { action, kind: 'rule', reason: rule[1].trim() };
    const record = /(Your graded record for calls like this[^\n]*?|No graded (?:past calls|case) match[^\n]*?)(?:\.\s*(?:\n|Closest|$)|\n|$)/.exec(body);
    const reason = record ? record[1].replace(/\s*\([^)]*\)\s*$/, '').trim() : 'Your graded record for this situation';
    return { action, kind: 'recall', reason };
};

/** Says which action was paused, and why. */
export const HeldInterceptBanner: React.FC<{ toolIds: readonly string[] }> = ({ toolIds }) => {
    const holds = useMemo(() => {
        const out: HeldIntercept[] = [];
        for (const id of toolIds) {
            if (!id) continue;
            const hit = heldInterceptFrom(readToolPayload(id)?.text);
            if (hit && !out.some(h => h.action === hit.action && h.reason === hit.reason)) out.push(hit);
        }
        return out;
    }, [toolIds]);
    if (holds.length === 0) return null;
    return (
        <div data-testid="held-intercept-banner" role="note" className="space-y-1 rounded-control border border-hairline bg-surface-panel/50 px-3 py-2">
            {holds.map(h => (
                <p key={`${h.action}:${h.reason}`} className="text-ui-dense leading-5 text-zinc-400">
                    <span className="mr-1.5 rounded-badge border border-hairline px-1 font-figure text-ui-2xs text-zinc-300">Held</span>
                    Paused <span className="font-figure text-zinc-300">{h.action}</span>
                    {h.kind === 'rule' ? ' — your standing rule: ' : ' — '}
                    <span className="text-zinc-300">{h.reason}</span>
                </p>
            ))}
        </div>
    );
};
