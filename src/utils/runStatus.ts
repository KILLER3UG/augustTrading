/**
 * The words and colors for the state of a run. Every state has a word, so color never stands alone. A run that the
 * trader stopped is neutral, and only a failure is red.
 */

/**
 * The green and red shades for gains and losses. Components name a role from here. `check:palette` refuses a raw shade,
 * so a new one is a new role.
 */
export const TONE = {
    positive: {
        text: 'text-emerald-400',
        softText: 'text-emerald-300',
        surface: 'bg-emerald-500/10',
        border: 'border-emerald-500/30',
        dot: 'bg-emerald-400',
        /** On a tinted background. */
        ink: 'text-emerald-200',
        /** For a caption or a percentage. */
        mutedText: 'text-emerald-400/80',
        /** Selected or pressed. */
        strongSurface: 'bg-emerald-500/20',
        /** Behind a whole panel or row. */
        faintSurface: 'bg-emerald-950/30',
        softBorder: 'border-emerald-500/20',
        strongBorder: 'border-emerald-500/40',
        /** For a confirm button that deletes, and the last price on the chart. */
        solid: 'bg-emerald-600',
        solidHover: 'enabled:hover:bg-emerald-700',
        /** For a floating badge. */
        glow: 'shadow-emerald-500/20',
        hoverText: 'hover:text-emerald-400',
        hoverSoftText: 'hover:text-emerald-300',
        hoverSurface: 'hover:bg-emerald-500/10',
        hoverStrongSurface: 'hover:bg-emerald-500/20',
        hoverBorder: 'hover:border-emerald-500/40',
        focusText: 'focus-visible:text-emerald-400',
        focusRing: 'focus-visible:ring-emerald-400',
        focusBorder: 'focus:border-emerald-400/50',
    },
    negative: {
        text: 'text-rose-400',
        softText: 'text-rose-300',
        surface: 'bg-rose-500/10',
        border: 'border-rose-500/30',
        dot: 'bg-rose-400',
        /** On a tinted background. */
        ink: 'text-rose-200',
        /** For a caption or a percentage. */
        mutedText: 'text-rose-400/80',
        /** Selected or pressed. */
        strongSurface: 'bg-rose-500/20',
        /** Behind a whole panel or row. */
        faintSurface: 'bg-rose-950/30',
        softBorder: 'border-rose-500/20',
        strongBorder: 'border-rose-500/40',
        /** For a confirm button that deletes, and the last price on the chart. */
        solid: 'bg-rose-600',
        solidHover: 'enabled:hover:bg-rose-700',
        /** For a floating badge. */
        glow: 'shadow-rose-500/20',
        hoverText: 'hover:text-rose-400',
        hoverSoftText: 'hover:text-rose-300',
        hoverSurface: 'hover:bg-rose-500/10',
        hoverStrongSurface: 'hover:bg-rose-500/20',
        hoverBorder: 'hover:border-rose-500/40',
        focusText: 'focus-visible:text-rose-400',
        focusRing: 'focus-visible:ring-rose-400',
        focusBorder: 'focus:border-rose-400/50',
    },
} as const;
/** "Copied", "saved" and the like. Not green, because next to a price that would look like a gain. */
export const DONE = {
    text: 'text-zinc-200',
    softText: 'text-zinc-200',
    ink: 'text-zinc-100',
    surface: 'bg-white/[0.06]',
    strongSurface: 'bg-white/[0.1]',
    faintSurface: 'bg-white/[0.06]',
    hoverStrongSurface: 'hover:bg-white/[0.1]',
    border: 'border-hairline',
    strongBorder: 'border-line',
    dot: 'bg-zinc-200',
} as const;
type Tone = keyof typeof TONE;
type ToneRole = keyof typeof TONE.positive;
export const toneClass = (tone: Tone, role: ToneRole = 'text'): string => TONE[tone][role];

/** Green for a gain, red for a loss, else `fallback`. The number and its sign always stand beside it. */
const READING_TONE = {
    gain: TONE.positive.text,
    loss: TONE.negative.text,
    flat: 'text-zinc-300',
} as const;

export const readingToneClass = (
    value: number | null | undefined,
    fallback: string = READING_TONE.flat,
): string =>
    typeof value === 'number' && Number.isFinite(value)
        ? value >= 0
            ? READING_TONE.gain
            : READING_TONE.loss
        : fallback;

/**
 * One sentence that says what to do. The provider's own text isn't shown, because it can hold addresses and the
 * request.
 */

/** Removes anything that looks like a key and shortens the text. */
export const sanitizeErrorText = (raw: unknown, maxLen = 300): string => {
    const message = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : '';
    return message
        .replace(/https?:\/\/\S+/gi, '[url]')
        .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '***')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen);
};

/** Full readable reason: the cause's own hint plus the sanitized provider
 *  message when there is one. Never empty — a failed step must always say why. */

/**
 * Classify a thrown error into the closed StepErrorKind set.
 *
 * Reads numeric fields only. Never branches on error TEXT to decide a
 * classification — provider wording varies by gateway and a substring test on
 * a message is how a 401 gets labelled "unknown".
 */
