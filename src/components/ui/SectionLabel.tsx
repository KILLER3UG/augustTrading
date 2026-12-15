import React from 'react';

interface SectionLabelProps extends React.HTMLAttributes<HTMLElement> {
    /** The element: a `p`/`span` caption, an `h3` when the label heads a
     *  section a reader navigates by, a `label` when it names a field. */
    as?: 'p' | 'span' | 'div' | 'h3' | 'h4' | 'label' | 'dt';
    /** Monospace caps, for a label that sits over a numeric column. */
    mono?: boolean;
    htmlFor?: string;
}

/**
 * The one section label: micro uppercase, wide tracking, ink tertiary. It
 * names a group of rows inside a surface — never the surface itself (that is
 * `SurfaceTitle`). Spacing and display stay the caller's `className`.
 */
export const SectionLabel: React.FC<SectionLabelProps> = ({ as: Tag = 'p', mono = false, className = '', children, ...rest }) => (
    <Tag className={`text-ui-2xs uppercase tracking-wider text-zinc-500${mono ? ' font-mono' : ''} ${className}`.trim()} {...rest}>
        {children}
    </Tag>
);
