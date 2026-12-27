/**
 * Up to three buttons under the newest answer, from the model's `suggest_next`. A button sends a reply or sets a price alert.
 * One tap turns them all off, so nothing is sent twice.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { readToolPayload } from '../../../services/trade/toolPayloadStore';
import { nextStepsFromPayloadText, type NextStepOption, type NextSteps } from '../../../services/trade/nextStepsCore';
import { armLevelWatch } from '../../../services/trade/watchService';
import { fmtPrice } from '../../../utils/formatters';
import { recordUsage } from '../../../services/learning/featureUsage';

/** Counted once per run, for the usage numbers. */
const countedShown = new Set<string>();

const nextStepsForEntry = (toolIds: readonly string[] | undefined): NextSteps | null => {
    if (!toolIds || toolIds.length === 0) return null;
    // The newest one replaces the others.
    for (let i = toolIds.length - 1; i >= 0; i -= 1) {
        const id = toolIds[i];
        if (!id) continue;
        const p = readToolPayload(id);
        if (!p || p.name !== 'suggest_next' || !p.ok) continue;
        const steps = nextStepsFromPayloadText(p.text);
        if (steps) return steps;
    }
    return null;
};

const NextStepStrip: React.FC<{
    toolIds?: string[];
    sessionId?: string;
    getMark: () => number | null;
    send: (raw: string) => Promise<void>;
}> = ({ toolIds, sessionId, getMark, send }) => {
    const steps = useMemo(() => nextStepsForEntry(toolIds), [toolIds]);
    const [settled, setSettled] = useState<string | null>(null);
    const shownKey = toolIds?.join(',') ?? '';
    useEffect(() => {
        if (!steps || !shownKey || countedShown.has(shownKey)) return;
        countedShown.add(shownKey);
        recordUsage('next_step.shown');
    }, [steps, shownKey]);
    if (!steps) return null;

    const choose = (o: NextStepOption): void => {
        if (settled) return;
        if (o.kind === 'watch' && o.symbol && typeof o.price === 'number') {
            const out = armLevelWatch({
                symbol: o.symbol,
                price: o.price,
                liveMark: getMark(),
                note: `Next step: ${steps.question} → ${o.label}`.slice(0, 200),
                sid: sessionId,
            });
            recordUsage('next_step.watch');
            setSettled(!out ? 'That level cannot be watched.'
                : out.result === 'armed' ? `Alert armed: ${o.symbol} ${out.condition} ${fmtPrice(o.price)}.`
                    : 'Price is already through that level — nothing to wait for.');
            return;
        }
        recordUsage('next_step.reply');
        setSettled(`Sent: ${o.label}`);
        void send(o.text || o.label);
    };

    return (
        <div
            data-testid="next-step-strip"
            className="motion-settle rounded-control border border-hairline bg-surface-page/60 px-2.5 py-2"
        >
            <p className="text-ui-dense text-zinc-300">{steps.question}</p>
            {settled ? (
                <p className="mt-1 text-ui-2xs text-zinc-500" data-testid="next-step-settled">{settled}</p>
            ) : (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {steps.options.map((o, i) => (
                        <button
                            key={`${o.label}-${i}`}
                            type="button"
                            data-testid="next-step-option"
                            data-kind={o.kind}
                            onClick={() => choose(o)}
                            className={`hit-target rounded-control border px-2 py-0.5 text-ui-dense transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 ${
                                i === 0
                                    ? 'border-zinc-500 bg-zinc-100 text-zinc-900 hover:bg-white'
                                    : 'border-hairline text-zinc-300 hover:bg-white/[0.06]'
                            }`}
                        >
                            {o.label}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
};

export default NextStepStrip;
