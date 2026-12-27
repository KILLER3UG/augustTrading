/** Puts the leaks of an autopsy into words. */
import {
    IMMEDIATE_STOP_MFE_MAX_R, MFE_GIVEBACK_EXIT_MAX_R, MFE_GIVEBACK_PEAK_R, type AutopsyBucketStat, type ExecutionAutopsyReport,
} from './autopsyReport';
import { roundTo2 } from './rounding';

type Measured = Pick<ExecutionAutopsyReport, 'mfeGiveback' | 'immediateStopOut' | 'behavioral' | 'bySession' | 'byRegime' | 'byPlaybook'>;

const bucketFindings = (name: string, buckets: readonly AutopsyBucketStat[], zone = ''): string[] =>
    buckets.filter(b => b.flaggedLeak).map(b =>
        `${name} leak (${b.key}${zone}, N=${b.sample}): WR ${Math.round(b.winRate * 100)}%, expectancy ${b.expectancyR}R.`);

export const describeFindings = (
    { mfeGiveback, immediateStopOut, behavioral, bySession, byRegime, byPlaybook }: Measured,
): string[] => {
    const clusters = behavioral.revengeClusters;
    const findings: string[] = [];
    if (mfeGiveback.flagged && mfeGiveback.rate !== null) {
        findings.push(
            `MFE giveback leak: ${mfeGiveback.count}/${mfeGiveback.eligible} (${Math.round(mfeGiveback.rate * 100)}%) trades reaching >= +${MFE_GIVEBACK_PEAK_R}R closed <= +${MFE_GIVEBACK_EXIT_MAX_R}R — review trailing stop or partial take-profit timing.`,
        );
    }
    if (immediateStopOut.flagged && immediateStopOut.rate !== null) {
        findings.push(
            `Immediate stop-out leak: ${immediateStopOut.count}/${immediateStopOut.eligible} (${Math.round(immediateStopOut.rate * 100)}%) losing trades reversed before reaching +${IMMEDIATE_STOP_MFE_MAX_R}R — entries are chasing into structural invalidation.`,
        );
    }
    if (clusters.length >= 2) {
        const revengeAvgR = roundTo2(clusters.reduce((s, c) => s + c.reentryOutcomeR, 0) / clusters.length);
        findings.push(
            `Revenge re-entry cluster: ${clusters.length} rapid same-symbol re-entr(y/ies) within 30m of a loss (avg post-loss re-entry ${revengeAvgR}R) — enforce a post-loss cooldown.`,
        );
    }
    findings.push(
        ...bucketFindings('Session', bySession, ' UTC'),
        ...bucketFindings('Regime', byRegime),
        ...bucketFindings('Playbook', byPlaybook),
    );
    return findings;
};

/** Findings already in MEMORY.md are recognised by this exact text, so new wording would save them a second time. */
export const formatAutopsyForPrompt = (report: ExecutionAutopsyReport): string => {
    if (!report.sufficientSample) {
        return report.refusalReason ?? '';
    }
    if (report.findings.length === 0) {
        return `Execution autopsy (N=${report.sampleCount}): avg ${report.efficiency.avgOutcomeR ?? 0}R, no statistical leaks detected.`;
    }
    return [
        `Execution autopsy (N=${report.sampleCount}, avg ${report.efficiency.avgOutcomeR ?? 0}R):`,
        ...report.findings.map(f => `- ${f}`),
    ].join('\n');
};
