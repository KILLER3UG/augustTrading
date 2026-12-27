/**
 * The ids of the setups that `scan_playbooks` finds. The scan, the tag on a proposed trade and the journal's numbers use them.
 * Loaded at startup, so this file imports nothing.
 */

export const PLAYBOOK_IDS = [
    'value_area_rotation',
    'failed_ib_extension',
    'wyckoff_spring',
    'wyckoff_utad',
    'sweep_structure_shift',
    'absorption_reversal',
    'trend_pullback',
    'turtle_soup',
    'vwap_reclaim',
] as const;

export type PlaybookId = typeof PLAYBOOK_IDS[number];

/** Canonical setup names supported by historical OHLCV `setup_replay` (subset of `PLAYBOOK_IDS` that run over single-timeframe candles). */
export const REPLAY_SUPPORTED_SETUPS = [
    'turtle_soup',
    'trend_pullback',
    'wyckoff_spring',
    'wyckoff_utad',
    'sweep_structure_shift',
    'vwap_reclaim',
    'absorption_reversal',
] as const;

export type ReplaySetupName = (typeof REPLAY_SUPPORTED_SETUPS)[number];

/** Normalise a caller-supplied id and prove it names a detector. */
export const asPlaybookId = (value: unknown): PlaybookId | null => {
    if (typeof value !== 'string') return null;
    const v = value.trim().toLowerCase();
    return (PLAYBOOK_IDS as readonly string[]).includes(v) ? v as PlaybookId : null;
};
