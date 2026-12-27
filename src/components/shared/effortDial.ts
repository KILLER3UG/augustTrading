/**
 * Is a control for the thinking effort on screen? Ctrl/Cmd+Shift+E works only then, because the trader must see what it
 * changes; groups and bots have none. Counted, because two can be mounted at once.
 */

let holders = 0;

export const retainEffortDial = (): void => { holders += 1; };

/** Never below zero, or the shortcut would stay off after a double release. */
export const releaseEffortDial = (): void => { holders = Math.max(0, holders - 1); };

export const effortDialUp = (): boolean => holders > 0;

/** Test seam — the count is module state, so suites that mount a panel would
 *  otherwise leak it into the next file. */
