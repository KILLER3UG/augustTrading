import React, { useMemo } from 'react';
import { MIN_ACCURACY_FILLS, MIN_RULE_PAIRS, scoreSignals, type VsRuleVerdict } from '../../../services/signals/signalAccuracy';
import type { SignalRow, SignalSummary } from '../../../types/signal';
import { signedR } from '../../../utils/trackingLabels';
import { pct } from './signalText';

/** The simple rule without a model, in a few words. `baselineLane` holds it in full. */
const BASELINE_RULE_SHORT = 'SMA20 cross long, 1:2';

const RULE_VERDICT_WORD: Record<VsRuleVerdict['verdict'], string> = {
    thin: 'cannot tell yet',
    beats_rule: 'beats the rule',
    loses_to_rule: 'the rule does better',
    cannot_tell: 'cannot tell yet',
};

/** The average hit rate of the simple rule, over the same calls. */
const averageRuleHitRate = (rows: SignalRow[]): number | null => {
    const rates = rows
        .map(r => r.resolution?.base?.ruleHitRate)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    return rates.length === 0 ? null : rates.reduce((a, b) => a + b, 0) / rates.length;
};

const Stat: React.FC<{ label: string; value: string; sub?: string }> = ({ label, value, sub }) => (
    <div className="min-w-0">
        <div className="mb-1 text-ui-2xs first-letter:uppercase text-zinc-500">{label}</div>
        <div className="truncate text-ui-sm font-semibold text-zinc-100" title={value}>{value}</div>
        {sub && <div className="truncate text-ui-2xs text-zinc-500" title={sub}>{sub}</div>}
    </div>
);

/** The results of the calls that a rule would have refused, next to those it would have passed. */
const GateShadow: React.FC<{ summary: SignalSummary }> = ({ summary }) => {
    const refused = summary.shadowRefusedR;
    const passed = summary.shadowPassedR;
    if (refused === null && passed === null) return null;
    return (
        <Stat
            label="Gate shadow"
            value={`${refused === null ? 'no refusals' : `refused ${signedR(refused)}`} · ${passed === null ? 'no passes' : `passed ${signedR(passed)}`}`}
            sub="mean outcome R of resolved calls on each side — the gate never blocked"
        />
    );
};

/** How good the calls were, compared with chance and with the simple rule. */
export const SignalStats: React.FC<{ rows: SignalRow[]; summary: SignalSummary }> = ({ rows, summary }) => {
    const scorecard = useMemo(() => scoreSignals(rows), [rows]);
    const ruleBaseline = useMemo(() => averageRuleHitRate(rows), [rows]);
    const fills = summary.won + summary.lost + summary.expired;
    return (
        <section className="grid grid-cols-2 gap-x-6 gap-y-5 border-y border-hairline py-5 sm:grid-cols-3 lg:grid-cols-7">
            <Stat
                label="Hit rate"
                value={pct(summary.hitRate)}
                sub={`${summary.won}W / ${summary.lost}L / ${summary.expired} expired of ${fills} fills`
                    + (scorecard.hitCi
                        ? ` · 95% CI ${(scorecard.hitCi.low * 100).toFixed(0)}–${(scorecard.hitCi.high * 100).toFixed(0)}%`
                        : '')}
            />
            <Stat
                label="Expectancy"
                value={summary.expectancyR === null ? '—' : signedR(summary.expectancyR)}
                sub="after fees, per filled call"
            />
            <Stat
                label="vs base"
                value={summary.baseRate === null || summary.hitRate === null
                    ? '—'
                    : `${pct(summary.hitRate)} vs ${pct(summary.baseRate)}`}
                sub={summary.lift === null
                    ? 'no same-levels baseline yet'
                    : `lift ${summary.lift >= 0 ? '+' : ''}${(summary.lift * 100).toFixed(1)} pts · N=${fills}${fills < MIN_ACCURACY_FILLS ? ' · thin' : ''}`
                        + (ruleBaseline === null ? '' : ` · rule ${pct(ruleBaseline)}`)}
            />
            <Stat
                label="vs fixed rule"
                value={scorecard.vsRule.diffR === null ? '—' : `${signedR(scorecard.vsRule.diffR)}/call`}
                sub={scorecard.vsRule.verdict === 'thin'
                    ? `${scorecard.vsRule.n} of ${MIN_RULE_PAIRS} paired calls · ${BASELINE_RULE_SHORT}`
                    : `${RULE_VERDICT_WORD[scorecard.vsRule.verdict]} · 95% CI ${signedR(scorecard.vsRule.ci!.low)} to ${signedR(scorecard.vsRule.ci!.high)} · N=${scorecard.vsRule.n}`}
            />
            <Stat
                label="Slugging"
                value={scorecard.slugging === null ? '—' : `${scorecard.slugging.toFixed(2)}×`}
                sub={scorecard.slugging === null
                    ? 'needs wins and losses'
                    : 'avg win ÷ avg loss, net R'}
            />
            <Stat
                label="Ambiguity"
                value={pct(summary.ambiguityRate)}
                sub="same-bar both-hit, settled stop-first"
            />
            <Stat
                label="Emitted"
                value={`${summary.emitted}`}
                sub={`${summary.open} open · ${summary.neverTriggered} no entry`}
            />
            <GateShadow summary={summary} />
        </section>
    );
};
