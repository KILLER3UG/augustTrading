/** A duration as text: "45s", from a minute on "1m 04s". Two digits, so that the width stays the same. */

export const formatElapsed = (seconds: number): string => {
    const s = Math.max(0, Math.round(seconds));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rest = s % 60;
    return `${m}m ${String(rest).padStart(2, '0')}s`;
};
