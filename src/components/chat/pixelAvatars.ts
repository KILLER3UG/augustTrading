/**
 * The pixel faces of the bots, as grids of 16×20 letters that `BotAvatar` draws. Each letter is a colour in the table
 * below:
 * `.` nothing, `H` head, `S` skin, `M` mouth or shadow, `C` cap, `V` vest, `T` tie, `E` eyes, `P` pupil, `W` name
 * plate, `1`–`4` extra colours of the role.
 */

export const PIXEL_GRID_W = 16;
export const PIXEL_GRID_H = 20;

type PixelToken =
    | '.' | 'H' | 'S' | 'M' | 'C' | 'V' | 'T' | 'E' | 'P' | 'W'
    | '1' | '2' | '3' | '4';

/** A row-major grid; each row is `PIXEL_GRID_W` chars long. */
type PixelGrid = ReadonlyArray<string>;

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

/** Mostly grey. Green and red are for wins and losses in the journal. */
const PIXEL_PALETTE: Record<PixelToken, string> = {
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

/** The colours of cap, tie and name plate for each role. */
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

// The grids: 20 rows of exactly 16 letters. From the top: empty (0-1), cap (2-5), face (6-9), mouth (10), shoulders
// (11-13), vest and tie (14-16), desk (17-19). Each role looks different, and tests check the form.

const BASE_ROWS: PixelGrid = [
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
    '..VTTWWWTTV.....',
    '..VTTTTTTTV.....',
    '..VVVVVVVVV.....',
    '...VVWWVVV......',
    '..3333333333....',
    '.3332222223334..',
    '..33333333334...',
];

/** Apply a role's row overrides on top of the shared base. */
const gridFromRows = (overrides: Readonly<Record<number, string>>): PixelGrid =>
    BASE_ROWS.map((row, index) => overrides[index] ?? row);

const GRIDS: Record<RolePreset, PixelGrid> = {
    // Risk: red visor, red tie, name plate glows red
    risk: gridFromRows({ 6: '..CHSPPPSSC.....' }),
    // Macro: blue cap, blue-tinted glasses, blue tie
    macro: gridFromRows({
        1: '................',
        2: '...CCCCCC.......',
        3: '..CHHHHHHHC.....',
        5: '..CHSSSSSSHC....',
        6: '..CHEEEEEC......',
        7: '..CHPPPPPPC.....',
    }),
    // Technical: green cap, no glasses, slim green tie (a thin column of T).
    technical: gridFromRows({
        12: '..VVVVVVVV......',
        13: '..VVVTTVVV......',
        14: '..VVTTTTVV......',
        15: '..VVVTTVVV......',
    }),
    // Sentiment: purple cap, head tilted slightly
    sentiment: gridFromRows({
        13: '..VTTTTTTTV.....',
        14: '..VTTWWWTTV.....',
        16: '...VVVVVVV......',
    }),
    // Moderator: gold sash across the chest (a wide T block), plain cap.
    moderator: gridFromRows({
        12: '..VVTTTTVV......',
        13: '..VTTTTTTV......',
        14: '..VTTWWWTTV.....',
        15: '..VTTTTTTV......',
        16: '..VVTTTTVV......',
    }),
    // Followup: cyan cap, antenna
    followup: gridFromRows({
        0: '....C...........',
        13: '..VTTTTTTTV.....',
        14: '..VTTWWWTTV.....',
    }),
    // Postmortem: grayscale, "reviewer" cap, a tiny W "chart pin" on the
    // chest pocket (single W token in row 13).
    postmortem: gridFromRows({
        12: '..VVVVVVVV......',
        13: '..VVVWWVVV......',
        14: '..VVVWWVVV......',
        15: '..VVVVVVVV......',
    }),
    // Execution: orange cap, hands on keyboard
    execution: gridFromRows({ 13: '..VVWWWWWVV.....' }),
    // Unknown: a generic analyst — used when we can't classify the seat.
    unknown: gridFromRows({
        1: '................',
        2: '....HHHHHH......',
        3: '...HSSSSSSH.....',
        4: '...HSSSSSSH.....',
        5: '...HHHHMMHH.....',
        6: '...HSEPSESH.....',
        7: '...HSPPPSH......',
        8: '...HSSMMSH......',
        9: '...HSSSSSH......',
        10: '...HHMMHHH......',
        11: '....VVVVV.......',
        12: '...VVTTTTV......',
        13: '...VTTWTTV......',
        14: '...VTTTTTV......',
        15: '...VVVVVVV......',
        16: '....VVVVV.......',
    }),
};
