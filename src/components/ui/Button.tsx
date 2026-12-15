import React from 'react';
import { TONE } from '../../utils/runStatus';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md';

const VARIANT: Record<ButtonVariant, string> = {
    /** The one filled action on a surface: white ink, the accent. */
    primary: 'bg-zinc-100 font-semibold text-zinc-950 enabled:hover:bg-white',
    /** A raised control: the highest surface step over a line edge. */
    secondary: 'border border-line bg-zinc-800/80 text-zinc-200 enabled:hover:bg-zinc-700',
    /** Chrome-quiet: no fill until hovered. */
    ghost: 'text-zinc-300 enabled:hover:bg-white/[0.06] enabled:hover:text-zinc-100',
    /** An action that removes or cancels something. */
    danger: `border ${TONE.negative.border} ${TONE.negative.surface} ${TONE.negative.softText} ${TONE.negative.hoverStrongSurface}`,
};

/** Both sizes clear DESIGN.md's 24px hit target. */
const SIZE: Record<ButtonSize, string> = {
    sm: 'min-h-6 px-2 py-1 text-ui-xs',
    md: 'min-h-7 px-3 py-1.5 text-ui-dense',
};

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
    variant?: ButtonVariant;
    size?: ButtonSize;
}

/**
 * The one text button. Variant and size are the whole vocabulary; layout
 * (`w-full`, `ml-auto`, a gap for an icon) is the caller's `className`.
 * `type` defaults to `button`, so a button inside a form never submits it by
 * accident. Icon-only controls keep their own square classes.
 */
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
    ({ variant = 'secondary', size = 'sm', type = 'button', className = '', children, ...rest }, ref) => (
        <button
            ref={ref}
            type={type}
            className={`inline-flex items-center justify-center gap-1.5 rounded-control transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 disabled:cursor-not-allowed disabled:opacity-40 ${SIZE[size]} ${VARIANT[variant]} ${className}`.trim()}
            {...rest}
        >
            {children}
        </button>
    ),
);
Button.displayName = 'Button';
