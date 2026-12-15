import React from 'react';

type TitleSize = 'surface' | 'dialog';

const TITLE_SIZE: Record<TitleSize, string> = {
    /** The heading a workspace surface or detail pane leads with. */
    surface: 'text-ui-xl font-semibold tracking-tight text-zinc-100',
    /** A dialog's or overlay's heading: one step smaller, no tracking. */
    dialog: 'text-lg font-semibold text-zinc-100',
};

interface SurfaceTitleProps extends React.HTMLAttributes<HTMLHeadingElement> {
    /** The heading level. A title is a heading, so it is never a `div`. */
    as?: 'h1' | 'h2' | 'h3';
    size?: TitleSize;
}

/**
 * The one title treatment. Every surface used to pick its own size and weight
 * (`text-2xl font-semibold`, `text-ui-lg sm:text-lg font-bold`, `font-serif
 * text-ui-xl`), so two panels side by side disagreed about which was the page.
 * Spacing and truncation stay the caller's `className`.
 */
export const SurfaceTitle: React.FC<SurfaceTitleProps> = ({ as: Tag = 'h2', size = 'surface', className = '', children, ...rest }) => (
    <Tag className={`${TITLE_SIZE[size]} ${className}`.trim()} {...rest}>
        {children}
    </Tag>
);
