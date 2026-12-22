/**
 * PlanRulerBar — the plan drawn to scale, low price on the left.
 *
 * The bar's two parts ARE the risk and the reward, so their lengths can be
 * compared before a number is read. Each tick on the reward side is one R. The
 * entry is August's proposal and wears August's colour; risk and reward are the
 * market's, and wear the market's.
 */
import React from 'react';
import type { PlanRuler } from '../../utils/planRuler';
import { toneClass } from '../../utils/runStatus';

const PlanRulerBar: React.FC<{ ruler: PlanRuler; label: string }> = ({ ruler, label }) => {
    const riskFirst = ruler.order[0] === 'stop';
    const part = (kind: 'risk' | 'reward'): string =>
        `h-full ${toneClass(kind === 'risk' ? 'negative' : 'positive', 'dot')} opacity-45`;
    return (
        <div className="relative h-5" role="img" aria-label={label} data-testid="plan-ruler">
            <div className="absolute inset-x-0 top-1/2 flex h-1 -translate-y-1/2 overflow-hidden rounded-full">
                <span className={part(riskFirst ? 'risk' : 'reward')} style={{ width: `${ruler.entryPct}%` }} />
                <span className={`flex-1 ${part(riskFirst ? 'reward' : 'risk')}`} />
            </div>
            {ruler.ticks.map(pct => (
                <span key={pct} className="absolute top-1/2 h-2.5 w-px -translate-x-1/2 -translate-y-1/2 bg-zinc-400"
                    style={{ left: `${pct}%` }} data-testid="plan-ruler-tick" />
            ))}
            <span className="absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-full bg-august"
                style={{ left: `${ruler.entryPct}%` }} data-testid="plan-ruler-entry" />
        </div>
    );
};

export default PlanRulerBar;
