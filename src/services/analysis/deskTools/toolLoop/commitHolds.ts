import type { ChartSnapshot } from '../../../../components/trade/chart/chartTypes';
import { recordUsage, sameCommitArgs } from '../../../learning/featureUsage';
import { beforeCommitHoldFor, recallHoldFor } from '../signalHolds';
import type { DeskToolCall, DeskToolResult } from '../types';

type HoldKind = 'before_commit' | 'recall_hold';

/**
 * Holds back a signal or a trade plan once, when the trader has a rule "run X first", or when past calls like it have
 * results that the model should see. The model may then send the same call again. Also counts whether a hold changed the call.
 */
export function createCommitHolds({ defaultSymbol, getChartSnapshot }: {
    defaultSymbol?: string | null;
    getChartSnapshot?: () => ChartSnapshot | null;
}) {
    const shown = new Set<string>();
    const held = new Map<string, { kinds: Set<HoldKind>; args: Record<string, unknown> }>();

    const noteHeld = (kind: HoldKind, call: DeskToolCall): void => {
        const prior = held.get(call.name);
        if (!prior?.kinds.has(kind)) recordUsage(`${kind}.held`);
        held.set(call.name, { kinds: new Set([...(prior?.kinds ?? []), kind]), args: prior?.args ?? call.arguments });
    };

    /** The reply for a call that has to wait, or null when it may run. */
    return async (
        call: DeskToolCall,
        toolsRun: ReadonlySet<string>,
        skillsRead: readonly string[],
    ): Promise<DeskToolResult | null> => {
        if (!held.has(call.name)) recordUsage('commit.attempted');
        const ruleHold = await beforeCommitHoldFor(call, toolsRun);
        if (ruleHold) {
            noteHeld('before_commit', call);
            return ruleHold;
        }
        const recallHold = await recallHoldFor(call, defaultSymbol ?? undefined, shown, getChartSnapshot, skillsRead);
        if (recallHold) {
            noteHeld('recall_hold', call);
            return recallHold;
        }
        const prior = held.get(call.name);
        if (prior) {
            held.delete(call.name);
            const outcome = sameCommitArgs(prior.args, call.arguments) ? 'committed_same' : 'committed_changed';
            if (prior.kinds.has('before_commit')) recordUsage(`before_commit.${outcome}`);
            if (prior.kinds.has('recall_hold')) recordUsage(`recall_hold.${outcome}`);
        }
        return null;
    };
}
