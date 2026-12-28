import React from 'react';
import type { LoggedTrade } from '../../../types';
import { TONE, toneClass } from '../../../utils/runStatus';
import { AlertTriangle, ShieldAlert, Zap } from '../../shared/Icons';

/** What the check against past trades said when the trade was proposed. */
export const MemoryCheckNote: React.FC<{ check: NonNullable<LoggedTrade['patternMemoryGate']> }> = ({ check }) => (
    <div className={`col-span-2 rounded-control border px-3 py-2 ${check.gateResult === 'HALT'
        ? ` ${TONE.negative.strongBorder} ${toneClass('negative', 'surface')}`
        : ' border-zinc-500/40 bg-zinc-500/10'}`}>
        <span className={`text-ui-2xs font-bold first-letter:uppercase flex items-center gap-1.5 ${check.gateResult === 'HALT' ? toneClass('negative') : 'text-zinc-400'}`}>
            {check.gateResult === 'HALT' ? (
                <>
                    <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Memory gate: halted</span>
                </>
            ) : check.gateResult === 'REDUCE_SIZE' ? (
                <>
                    <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Memory gate: reduce size</span>
                </>
            ) : (
                <>
                    <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Memory gate: warning</span>
                </>
            )}
        </span>
        <p className="text-ui-dense text-zinc-400 mt-1 leading-relaxed">{check.reason}</p>
        {check.historicalFailures.length > 0 && (
            <p className="text-ui-xs text-zinc-500 mt-1">
                Matched: {check.historicalFailures.map(f => `${f.outcome ?? ''}${f.coinName ? ` ${f.coinName}` : ''}${f.direction ? ` ${f.direction}` : ''}`).join(' · ')}
            </p>
        )}
    </div>
);
