/**
 * One status vocabulary for the whole run.
 *
 * Before this, "running", "failed" and "cancelled" were painted
 * independently at each render site, so a red ✕ could mean a rate limit, a
 * parse failure or a dead data feed and the user had no way to tell — and a
 * user-initiated Stop was coloured the same as a provider failure.
 *
 * Two rules this enforces:
 *   · status is never carried by colour alone — every state has a word;
 *   · `stopped` is NEUTRAL and only `errored` is destructive. Cancelling your
 *     own run is not a loss.
 */





/**
 * The one semantic-tone scale for positive/negative UI: signed numbers,
 * pills, badges, deltas. Components name an intent here instead of spelling
 * the emerald/rose families, so a green readout means the same thing
 * everywhere. These are the ONLY emerald/rose utilities in the chrome:
 * `check:palette` fails a raw `rose-NNN` / `emerald-NNN` in a component, so a
 * new shade is a new role here (one place, both tones), never an inline step.
 */
export const TONE = {
    positive: {
        text: 'text-emerald-400',
        softText: 'text-emerald-300',
        surface: 'bg-emerald-500/10',
        border: 'border-emerald-500/30',
        dot: 'bg-emerald-400',
        /** Text sitting ON a tinted surface (a failure row, a danger banner). */
        ink: 'text-emerald-200',
        /** A quiet secondary line in the tone (a caption, a percentage). */
        mutedText: 'text-emerald-400/80',
        /** The selected / pressed fill, one step above `surface`. */
        strongSurface: 'bg-emerald-500/20',
        /** The deep wash behind a whole panel or row. */
        faintSurface: 'bg-emerald-950/30',
        softBorder: 'border-emerald-500/20',
        strongBorder: 'border-emerald-500/40',
        /** The one solid fill: a destructive confirm, the chart's last-price tag. */
        solid: 'bg-emerald-600',
        solidHover: 'enabled:hover:bg-emerald-700',
        /** The one tinted glow, for an outcome badge that floats. */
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
        /** Text sitting ON a tinted surface (a failure row, a danger banner). */
        ink: 'text-rose-200',
        /** A quiet secondary line in the tone (a caption, a percentage). */
        mutedText: 'text-rose-400/80',
        /** The selected / pressed fill, one step above `surface`. */
        strongSurface: 'bg-rose-500/20',
        /** The deep wash behind a whole panel or row. */
        faintSurface: 'bg-rose-950/30',
        softBorder: 'border-rose-500/20',
        strongBorder: 'border-rose-500/40',
        /** The one solid fill: a destructive confirm, the chart's last-price tag. */
        solid: 'bg-rose-600',
        solidHover: 'enabled:hover:bg-rose-700',
        /** The one tinted glow, for an outcome badge that floats. */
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
/**
 * "It worked": copied, connected, saved, approved, selected. Ink, never green,
 * because green is the market's and a green tick beside a price reads as a
 * gain. The word or the icon beside it says what happened.
 */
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

/**
 * The tone of a signed reading (P&L, alpha, a win-rate delta): a gain is
 * emerald, a loss rose, and a missing reading falls back to neutral.
 *
 * Call sites always print the number and its sign beside the colour, so the
 * tone never carries the meaning alone. `fallback` lets a caller keep its own
 * neutral shade for "no reading yet" (e.g. zinc-500) without a second ladder.
 */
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

/** Human word for a machine-readable failure cause. */

/** One actionable sentence per cause. The raw provider body is never shown —
 *  it can carry URLs and request dumps. */


/** Strip anything shaped like a credential and cap the length before an error
 *  string reaches the UI. Mirrors the pipeline's own fallback sanitizer so
 *  both paths behave identically. */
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
