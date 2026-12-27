import React from 'react';
import type { TurnTrace } from '../../../services/trade/chatStore';

/** The measured side of a turn: tokens, time, refusals, and whether the model's cache could be used. */
export const TurnTraceDetails: React.FC<{ trace: TurnTrace }> = ({ trace }) => (
    <details data-testid="turn-trace" className="mt-0.5 py-0.5">
        <summary className="cursor-pointer select-none font-figure text-ui-2xs text-zinc-500">
            Trace · {trace.cacheWarm === null
                ? 'first turn'
                : trace.cacheWarm
                    ? 'cache warm'
                    : 'prefix changed'}
            {' · '}{trace.tokensIn}/{trace.tokensOut} tok
            {trace.gateRefusals > 0 ? ` · ${trace.gateRefusals} refused` : ''}
        </summary>
        <div className="mt-1 space-y-0.5 font-mono text-ui-2xs text-zinc-500">
            <p>SYSTEM prefix hash: <span className="text-zinc-300">{trace.prefixHash}</span>
                {' · '}
                <span className={trace.cacheWarm === false ? 'text-zinc-200' : ''}>
                    {trace.cacheWarm === null
                        ? 'FIRST TURN'
                        : trace.cacheWarm
                            ? 'CACHE WARM'
                            : 'PREFIX CHANGED'}
                </span>
            </p>
            {trace.tier0Revision && (
                <p>Tier 0 CONTEXT revision: <span className="text-zinc-300">{trace.tier0Revision}</span></p>
            )}
            <p>turn {trace.totalMs}ms · in {trace.tokensIn} tok / out {trace.tokensOut} tok
                {trace.gateRefusals > 0 ? ` · ${trace.gateRefusals} gate refusal${trace.gateRefusals === 1 ? '' : 's'}` : ''}
                {trace.microCompactChars ? ` · microcompaction −${trace.microCompactChars.toLocaleString()} chars` : ''}
            </p>
        </div>
    </details>
);
