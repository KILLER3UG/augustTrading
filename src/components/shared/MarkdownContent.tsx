import React, { lazy, memo, Suspense } from 'react';

interface MarkdownContentProps {
  /** Markdown text to render. */
  content: string;
  /** True while the message is actively streaming (enables block-split memoization + chunk fade). */
  streaming?: boolean;
  /** Extra classes for the prose wrapper (e.g. text color overrides). */
  className?: string;
}

/**
 * Shows text with its formatting. That part is large and loads with the first answer; until then the plain text shows.
 * With the same text nothing is drawn again.
 */
const MarkdownRenderer = lazy(() => import('./MarkdownRenderer'));

const MarkdownFallback: React.FC<MarkdownContentProps> = ({ content, className }) => (
  <div className={`text-ui-base leading-relaxed text-zinc-300 whitespace-pre-wrap ${className ?? ''}`}>
    {content || ''}
  </div>
);

const MarkdownContent: React.FC<MarkdownContentProps> = ({ content, streaming, className }) => (
  <Suspense fallback={<MarkdownFallback content={content} className={className} />}>
    <MarkdownRenderer content={content} streaming={streaming} className={className} />
  </Suspense>
);

export default memo(MarkdownContent);
