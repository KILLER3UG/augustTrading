import React from 'react';
import { TONE } from '../../utils/runStatus';

export type PillTone = 'up' | 'down' | 'warn' | 'info' | 'neutral';

/** `up` and `down` use the colours from `utils/runStatus`, so green always means a gain or a rising market. */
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

/** A small coloured label. */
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

/**
 * Shown when a check rejected the direction of an analysis (`verdictReview`). Its Neutral is then a failed result, not
 * advice to stay out.
 */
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
