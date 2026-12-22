import React from 'react';
import { TONE } from '../../utils/runStatus';

export type PillTone = 'up' | 'down' | 'warn' | 'info' | 'neutral';

/**
 * The theme's semantic colors, declared once. `up`/`down` come from the one
 * tone scale in `utils/runStatus`, so a pill that reads green here means GAIN
 * or BULLISH everywhere in the app.
 */
const PILL_TONE: Record<PillTone, string> = {
    up: `${TONE.positive.border} ${TONE.positive.surface} ${TONE.positive.text}`,
    down: `${TONE.negative.border} ${TONE.negative.surface} ${TONE.negative.text}`,
    warn: 'border-zinc-500/30 bg-zinc-500/10 text-zinc-400',
    info: 'border-zinc-500/30 bg-zinc-500/10 text-zinc-400',
    neutral: 'border-hairline bg-white/[0.04] text-zinc-400',
};

interface StatusPillProps {
    tone?: PillTone;
    icon?: React.ReactNode;
    children: React.ReactNode;
    /** Uppercase micro-caps for state readouts, sentence case for data. */
    kicker?: boolean;
    className?: string;
    title?: string;
    'data-testid'?: string;
}

/** Small semantic pill — the one place a colored "this is up / this is a
 *  warning" chip is assembled, so tables and headers stop hand-rolling the
 *  same three border/bg/text classes. */
const StatusPill: React.FC<StatusPillProps> = ({
    tone = 'neutral',
    icon,
    children,
    kicker = false,
    className = '',
    title,
    ...rest
}) => (
    <span
        title={title}
        className={`inline-flex shrink-0 items-center gap-1 rounded-badge border px-1.5 py-0.5 font-semibold ${
            kicker ? 'text-ui-2xs first-letter:uppercase' : 'text-ui-xs'
        } ${PILL_TONE[tone]} ${className}`.trim()}
        {...rest}
    >
        {icon}
        {children}
    </span>
);

export default React.memo(StatusPill);

/** The quarantined-verdict badge — ONE home, now that two surfaces draw it.
 *
 *  A `verdictReview` stamp means an integrity gate OVERRODE the direction (no
 *  aligned analyst cited, ungrounded levels, an unparseable or truncated plan),
 *  so the Neutral on the card is a MEASUREMENT FAILURE, never a deliberate
 *  no-trade. The Journal's row and the conversation's verdict card each used to
 *  carry a hand-copied twin; that is how the trade surface shipped a quarantined
 *  plan as a confident Neutral while the Journal called the same plan out. */
export const VerdictReviewPill: React.FC<{
    reason: string;
    className?: string;
    'data-testid'?: string;
}> = ({ reason, className, ...rest }) => (
    <StatusPill
        tone="warn"
        kicker
        className={className}
        title={`Quarantined verdict (${reason}) — a parse/integrity failure, not a neutral opinion`}
        {...rest}
    >
        Review
    </StatusPill>
);
