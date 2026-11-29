/**
 * pixelAvatars — procedural pixel-art avatars for the bot roster.
 *
 * The reference imagery (poker-visor analysts at stylized terminals) is
 * licensed. We don't ship sprites; we draw the avatars at runtime from a
 * 16×20 character grid. Each cell becomes one absolutely-positioned span in
 * `BotAvatar`, which sizes them so the sprite stays crisp — the art is the
 * grid, not a bitmap.
 *
 * Why a char grid and not a true bitmap? Two reasons:
 *   1. The grid is JSON-serializable — easy to read, test, and tweak.
 *   2. Tokens (`H`, `S`, `C`, `M`, `T`, `V`, `E`, `P`, `W`, `1`–`4`) map
 *      to a small palette table that the React renderer resolves to actual
 *      CSS colors, so a role swap is a one-line change.
 *
 * Tokens:
 *   `.`  transparent
 *   `H`  head / face (role-tinted)
 *   `S`  skin (neutral)
 *   `M`  mouth / visor shadow
 *   `C`  cap / visor
 *   `V`  vest / jacket
 *   `T`  tie / collar accent
 *   `E`  eyes (white)
 *   `P`  pupil (black)
 *   `W`  badge / name plate
 *   `1`–`4`  role accent stripes (chair, lamp, monitor, etc.)
 */

export const PIXEL_GRID_W = 16;
export const PIXEL_GRID_H = 20;

export type PixelToken =
    | '.' | 'H' | 'S' | 'M' | 'C' | 'V' | 'T' | 'E' | 'P' | 'W'
    | '1' | '2' | '3' | '4';

/** A row-major grid; each row is `PIXEL_GRID_W` chars long. */
export type PixelGrid = ReadonlyArray<string>;

export type RolePreset =
    | 'risk'
    | 'macro'
    | 'technical'
    | 'sentiment'
    | 'moderator'
    | 'followup'
    | 'postmortem'
    | 'execution'
    | 'unknown';

/**
 * The palette. We deliberately keep accents muted (zinc scale + a couple of
 * semantic colors) so an avatar stays inside the AGENTS.md "intentionally
 * black/gray" rule. WIN/LOSS colors belong to the journal rows, not the face.
 */
export const PIXEL_PALETTE: Record<PixelToken, string> = {
    '.': 'transparent',
    H: '#27272a',     // zinc-800 — head silhouette
    S: '#a1a1aa',     // zinc-400 — skin
    M: '#18181b',     // zinc-900 — mouth/visor shadow
    C: '#3f3f46',     // zinc-700 — cap/visor top (overridden per role)
    V: '#52525b',     // zinc-600 — vest
    T: '#e4e4e7',     // zinc-200 — tie/collar (overridden per role)
    E: '#fafafa',     // zinc-50  — eyes
    P: '#09090b',     // zinc-950 — pupils
    W: '#fbbf24',     // warm gold hex (overridden per role)
    '1': '#0c4a6e',   // deep blue hex - monitor bezel
    '2': '#0e7490',   // teal hex - monitor screen
    '3': '#1e293b',   // slate-800 — desk
    '4': '#334155',   // slate-700 — desk highlight
};

/** Per-role color overrides for the cap/visor (`C`), tie (`T`), and
 *  name plate (`W`). Status colors stay muted — see AGENTS.md "intentionally
 *  black/gray". */
export const ROLE_ACCENTS: Record<RolePreset, { C: string; T: string; W: string }> = {
    risk:       { C: '#7f1d1d', T: '#fecaca', W: '#f87171' }, // rose
    macro:      { C: '#1e3a8a', T: '#bfdbfe', W: '#60a5fa' }, // blue
    technical:  { C: '#14532d', T: '#bbf7d0', W: '#4ade80' }, // green
    sentiment:  { C: '#581c87', T: '#e9d5ff', W: '#c084fc' }, // purple
    moderator:  { C: '#27272a', T: '#fbbf24', W: '#fbbf24' }, // zinc + gold sash
    followup:   { C: '#155e75', T: '#a5f3fc', W: '#22d3ee' }, // cyan
    postmortem: { C: '#3f3f46', T: '#d4d4d8', W: '#a1a1aa' }, // grayscale
    execution:  { C: '#78350f', T: '#fed7aa', W: '#fb923c' }, // orange
    unknown:    { C: '#3f3f46', T: '#d4d4d8', W: '#a1a1aa' },
};

/** The one pose each role has, as a 16×20 grid. */
export const buildGridForRole = (role: RolePreset): PixelGrid => GRIDS[role];

/** Resolve a token to its final CSS color for a given role. */
export const colorForToken = (token: PixelToken, role: RolePreset): string => {
    const accent = ROLE_ACCENTS[role];
    if (token === 'C') return accent.C;
    if (token === 'T') return accent.T;
    if (token === 'W') return accent.W;
    return PIXEL_PALETTE[token];
};

// ─── Grids (16 wide × 20 tall) ──────────────────────────────────────────────
// Each row is exactly 16 chars. Tokens from the table above.
//
// Layout (rows 0-19):
//   0-1   empty (clear above the head)
//   2-5   cap / hat
//   6-9   face + eyes
//   10    mouth / shadow
//   11-13 shoulders / collar
//   14-16 vest + tie
//   17-19 desk surface
//
// The grids are intentionally distinct per role so a roster reads at a glance
// (a green-cap analyst vs a gold-sashed referee is the point). Tests pin the
// per-role row shapes so a careless edit shows up immediately.

const GRIDS: Record<RolePreset, PixelGrid> = {
    // Risk: red visor, red tie, name plate glows red
    risk: [
        '................',
        '...CCCCCC.......',
        '..CHHHHHHHC.....',
        '..CHSSSSSSHC....',
        '..CHSSSSSSHC....',
        '..CHHHMMHHHC....',
        '..CHSPPPSSC.....',
        '..CHSPPPSSC.....',
        '..CHSSMMSSC.....',
        '..CHSSSSSSC.....',
        '..CHHMMHHHC.....',
        '...VVVVVVV......',
        '..VVTTTTTVV.....',
        '..VTTWWWTTV.....',
        '..VTTTTTTTV.....',
        '..VVVVVVVVV.....',
        '...VVWWVVV......',
        '..3333333333....',
        '.3332222223334..',
        '..33333333334...',
    ],
    // Macro: blue cap, blue-tinted glasses, blue tie
    macro: [
        '................',
        '................',
        '...CCCCCC.......',
        '..CHHHHHHHC.....',
        '..CHSSSSSSHC....',
        '..CHSSSSSSHC....',
        '..CHEEEEEC......',
        '..CHPPPPPPC.....',
        '..CHSSMMSSC.....',
        '..CHSSSSSSC.....',
        '..CHHMMHHHC.....',
        '...VVVVVVV......',
        '..VVTTTTTVV.....',
        '..VTTWWWTTV.....',
        '..VTTTTTTTV.....',
        '..VVVVVVVVV.....',
        '...VVWWVVV......',
        '..3333333333....',
        '.3332222223334..',
        '..33333333334...',
    ],
    // Technical: green cap, no glasses, slim green tie (a thin column of T).
    technical: [
        '................',
        '...CCCCCC.......',
        '..CHHHHHHHC.....',
        '..CHSSSSSSHC....',
        '..CHSSSSSSHC....',
        '..CHHHMMHHHC....',
        '..CHSEPSESC.....',
        '..CHSPPPSSC.....',
        '..CHSSMMSSC.....',
        '..CHSSSSSSC.....',
        '..CHHMMHHHC.....',
        '...VVVVVVV......',
        '..VVVVVVVV......',
        '..VVVTTVVV......',
        '..VVTTTTVV......',
        '..VVVTTVVV......',
        '...VVWWVVV......',
        '..3333333333....',
        '.3332222223334..',
        '..33333333334...',
    ],
    // Sentiment: purple cap, head tilted slightly
    sentiment: [
        '................',
        '...CCCCCC.......',
        '..CHHHHHHHC.....',
        '..CHSSSSSSHC....',
        '..CHSSSSSSHC....',
        '..CHHHMMHHHC....',
        '..CHSEPSESC.....',
        '..CHSPPPSSC.....',
        '..CHSSMMSSC.....',
        '..CHSSSSSSC.....',
        '..CHHMMHHHC.....',
        '...VVVVVVV......',
        '..VVTTTTTVV.....',
        '..VTTTTTTTV.....',
        '..VTTWWWTTV.....',
        '..VVVVVVVVV.....',
        '...VVVVVVV......',
        '..3333333333....',
        '.3332222223334..',
        '..33333333334...',
    ],
    // Moderator: gold sash across the chest (a wide T block), plain cap.
    moderator: [
        '................',
        '...CCCCCC.......',
        '..CHHHHHHHC.....',
        '..CHSSSSSSHC....',
        '..CHSSSSSSHC....',
        '..CHHHMMHHHC....',
        '..CHSEPSESC.....',
        '..CHSPPPSSC.....',
        '..CHSSMMSSC.....',
        '..CHSSSSSSC.....',
        '..CHHMMHHHC.....',
        '...VVVVVVV......',
        '..VVTTTTVV......',
        '..VTTTTTTV......',
        '..VTTWWWTTV.....',
        '..VTTTTTTV......',
        '..VVTTTTVV......',
        '..3333333333....',
        '.3332222223334..',
        '..33333333334...',
    ],
    // Followup: cyan cap, antenna
    followup: [
        '....C...........',
        '...CCCCCC.......',
        '..CHHHHHHHC.....',
        '..CHSSSSSSHC....',
        '..CHSSSSSSHC....',
        '..CHHHMMHHHC....',
        '..CHSEPSESC.....',
        '..CHSPPPSSC.....',
        '..CHSSMMSSC.....',
        '..CHSSSSSSC.....',
        '..CHHMMHHHC.....',
        '...VVVVVVV......',
        '..VVTTTTTVV.....',
        '..VTTTTTTTV.....',
        '..VTTWWWTTV.....',
        '..VVVVVVVVV.....',
        '...VVWWVVV......',
        '..3333333333....',
        '.3332222223334..',
        '..33333333334...',
    ],
    // Postmortem: grayscale, "reviewer" cap, a tiny W "chart pin" on the
    // chest pocket (single W token in row 13).
    postmortem: [
        '................',
        '...CCCCCC.......',
        '..CHHHHHHHC.....',
        '..CHSSSSSSHC....',
        '..CHSSSSSSHC....',
        '..CHHHMMHHHC....',
        '..CHSEPSESC.....',
        '..CHSPPPSSC.....',
        '..CHSSMMSSC.....',
        '..CHSSSSSSC.....',
        '..CHHMMHHHC.....',
        '...VVVVVVV......',
        '..VVVVVVVV......',
        '..VVVWWVVV......',
        '..VVVWWVVV......',
        '..VVVVVVVV......',
        '...VVWWVVV......',
        '..3333333333....',
        '.3332222223334..',
        '..33333333334...',
    ],
    // Execution: orange cap, hands on keyboard
    execution: [
        '................',
        '...CCCCCC.......',
        '..CHHHHHHHC.....',
        '..CHSSSSSSHC....',
        '..CHSSSSSSHC....',
        '..CHHHMMHHHC....',
        '..CHSEPSESC.....',
        '..CHSPPPSSC.....',
        '..CHSSMMSSC.....',
        '..CHSSSSSSC.....',
        '..CHHMMHHHC.....',
        '...VVVVVVV......',
        '..VVTTTTTVV.....',
        '..VVWWWWWVV.....',
        '..VTTTTTTTV.....',
        '..VVVVVVVVV.....',
        '...VVWWVVV......',
        '..3333333333....',
        '.3332222223334..',
        '..33333333334...',
    ],
    // Unknown: a generic analyst — used when we can't classify the seat.
    unknown: [
        '................',
        '................',
        '....HHHHHH......',
        '...HSSSSSSH.....',
        '...HSSSSSSH.....',
        '...HHHHMMHH.....',
        '...HSEPSESH.....',
        '...HSPPPSH......',
        '...HSSMMSH......',
        '...HSSSSSH......',
        '...HHMMHHH......',
        '....VVVVV.......',
        '...VVTTTTV......',
        '...VTTWTTV......',
        '...VTTTTTV......',
        '...VVVVVVV......',
        '....VVVVV.......',
        '..3333333333....',
        '.3332222223334..',
        '..33333333334...',
    ],
};
