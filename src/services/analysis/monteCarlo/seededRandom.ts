/** Random numbers that repeat: the same seed always gives the same series, so the same setup always gives the same answer. */

export type Random = () => number;

/** Numbers from 0 up to 1. This is the mulberry32 generator. */
export const seededRandom = (seed: number): Random => {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

/** A seed made from everything that names a setup. Another setup gets other numbers. This is the FNV-1a hash. */
export const seedFrom = (parts: readonly (string | number)[]): number => {
    const text = parts.join('|');
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
};

/** A number from the normal distribution with mean 0 and deviation 1 (Box-Muller). */
export const randomNormal = (random: Random): number => {
    // The logarithm of 0 is infinite.
    const u1 = Math.max(random(), 1e-300);
    const u2 = random();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
};
