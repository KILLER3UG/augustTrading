/**
 * Checks that a plan's stop and targets are on the right side of the entry.
 * Long: stop < entry < tp1 <= tp2 <= tp3. Short: the reverse.
 * A level on the wrong side is mirrored across the entry, which keeps the distance the model stated. A level exactly on
 * the entry can't be mirrored, so it is reported.
 */

type LevelOrderDirection = 'Long' | 'Short' | 'Neutral';

interface LevelOrderingResult {
  /** Whether the input was already in order. */
  ok: boolean;
  /** Mirrored when it was on the wrong side. Null when missing. */
  correctedStopLoss: number | null;
  /** As many as in the input, with gaps in the same places. */
  correctedTakeProfits: Array<number | null>;
  /** What was changed. Empty when nothing was. */
  fixes: string[];
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Mirroring leaves digits such as 95499.90000000001. */
function roundLevel(value: number): number {
  return parseFloat(value.toFixed(10));
}

function fmt(value: number | null): string {
  return value === null ? 'missing' : String(value);
}

/**
 * Returns the levels in the right order and what was changed. The input stays as it is. A neutral plan, an unusable
 * entry and missing levels pass through.
 */
export function sanitizeLevelOrdering(
  direction: LevelOrderDirection,
  entry: number | null | undefined,
  stopLoss: number | null | undefined,
  takeProfitLevels: Array<number | null | undefined>,
): LevelOrderingResult {
  const passthroughStop = isFiniteNumber(stopLoss) ? stopLoss : null;
  const passthroughTps = takeProfitLevels.map((tp) => (isFiniteNumber(tp) ? tp : null));
  if (direction === 'Neutral' || !isFiniteNumber(entry) || entry <= 0) {
    return { ok: true, correctedStopLoss: passthroughStop, correctedTakeProfits: passthroughTps, fixes: [] };
  }

  const fixes: string[] = [];
  const isLong = direction === 'Long';

  let correctedStopLoss: number | null = passthroughStop;
  if (correctedStopLoss !== null) {
    const stopOnRiskSide = isLong ? correctedStopLoss < entry : correctedStopLoss > entry;
    if (!stopOnRiskSide) {
      if (correctedStopLoss === entry) {
        fixes.push(
          `${direction} stop loss sits exactly on the ${fmt(entry)} entry — zero risk distance; ` +
          'cannot be mirrored, plan left as-is and flagged.',
        );
      } else {
        const mirrored = roundLevel(2 * entry - correctedStopLoss);
        fixes.push(
          `${direction} stop loss ${fmt(correctedStopLoss)} is on the wrong side of the ${fmt(entry)} entry` +
          ` (a ${isLong ? 'long stop must sit below' : 'short stop must sit above'} it)` +
          ` — mirrored to ${fmt(mirrored)}.`,
        );
        correctedStopLoss = mirrored;
      }
    }
  }

  // A target on the entry earns nothing and has no mirror. It stays as it is, so that the outcome check refuses the
  // plan instead of counting a win.
  const correctedTakeProfits = passthroughTps.map((tp) => {
    if (tp === null) return null;
    const tpOnRewardSide = isLong ? tp > entry : tp < entry;
    if (tpOnRewardSide) return tp;
    if (tp === entry) {
      fixes.push(
        `${direction} take-profit sits exactly on the ${fmt(entry)} entry — zero reward distance; ` +
        'cannot be mirrored, plan left as-is and flagged.',
      );
      return tp;
    }
    const mirrored = roundLevel(2 * entry - tp);
    fixes.push(
      `${direction} take-profit ${fmt(tp)} is on the wrong side of the ${fmt(entry)} entry` +
      ` (a ${isLong ? 'long target must sit above' : 'short target must sit below'} it)` +
      ` — mirrored to ${fmt(mirrored)}.`,
    );
    return mirrored;
  });

  // Each target must be further into profit than the one before.
  const present = correctedTakeProfits
    .map((tp, index) => ({ tp, index }))
    .filter((item): item is { tp: number; index: number } => item.tp !== null);
  const ladderBroken = present.some((item, i) => {
    const prev = present[i - 1];
    return i > 0 && prev !== undefined && (isLong ? item.tp < prev.tp : item.tp > prev.tp);
  });
  if (ladderBroken) {
    const sortedValues = present.map((p) => p.tp).sort((a, b) => (isLong ? a - b : b - a));
    present.forEach((p, k) => {
      correctedTakeProfits[p.index] = sortedValues[k];
    });
    fixes.push(
      `${direction} take-profit ladder was not monotonic (${present.map((p) => fmt(p.tp)).join(' → ')})` +
      ` — re-sorted so TP1..TP3 ${isLong ? 'ascend' : 'descend'} away from entry.`,
    );
  }

  return { ok: fixes.length === 0, correctedStopLoss, correctedTakeProfits, fixes };
}
