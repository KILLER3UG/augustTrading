/**
 * A line that opens to more. Always the browser's `<details>`, which works with the keyboard by itself. The caller
 * gives the line, the content and the looks.
 */
import React from 'react';

interface DisclosureProps {
    /** The toggle's content. */
    summary: React.ReactNode;
    /** The panel's content. */
    children: React.ReactNode;
    /** The `<details>` element's classes. */
    className?: string;
    /** The `<summary>`'s classes. */
    summaryClassName?: string;
    /** The body's classes. */
    bodyClassName?: string;
    /** Controlled open state. Omit it and the element keeps its own. */
    open?: boolean;
    /** Fired with the new open state whenever the disclosure is toggled. */
    onToggle?: (open: boolean) => void;
    /** The accessible name of the toggle. */
    label?: string;
    /** Recorded on the element as `data-state` — the transcript's own
     *  vocabulary for "running" and "ok". */
    state?: string;
    /** The body's ref. A disclosure whose body scrolls needs to reach it. */
    bodyRef?: React.Ref<HTMLDivElement>;
    /** The body's scroll handler. */
    onBodyScroll?: React.UIEventHandler<HTMLDivElement>;
    /** The body's extra attributes (a `role`, an `aria-label`). */
    bodyProps?: React.HTMLAttributes<HTMLDivElement>;
    /** The `<details>` element's extra attributes (a `data-fold-count`). */
    detailsProps?: React.HTMLAttributes<HTMLElement> & Record<string, unknown>;
    testId?: string;
}

const Disclosure: React.FC<DisclosureProps> = ({
    summary,
    children,
    className = '',
    summaryClassName = '',
    bodyClassName = '',
    open,
    onToggle,
    label,
    state,
    bodyRef,
    onBodyScroll,
    bodyProps,
    detailsProps,
    testId,
}) => (
    <details
        className={className.trim()}
        data-state={state}
        data-testid={testId}
        open={open}
        onToggle={e => onToggle?.((e.target as HTMLDetailsElement).open)}
        {...detailsProps}
    >
        <summary className={summaryClassName.trim()} aria-label={label}>
            {summary}
        </summary>
        <div className={`disclosure-body ${bodyClassName}`.trim()} ref={bodyRef} onScroll={onBodyScroll} {...bodyProps}>
            {children}
        </div>
    </details>
);

export default React.memo(Disclosure);
