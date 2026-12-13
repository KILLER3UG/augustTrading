import React, { memo, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import { openTurnCitation, parseTurnCitationHref } from '../../utils/turnCitation';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import { Check, Copy } from './Icons';
import { copyText } from '../../utils/clipboard';
import { parseCodeFenceLanguage } from '../../utils/toolPayloadFormat';
import {
  appendStreamChunk,
  canRenderPlainStreamingProse,
  splitStableMarkdownBlocks,
  type StreamFadeChunk,
} from '../../utils/markdownBlocksCore';
import { toneClass } from '../../utils/runStatus';

// ─── Math preparation ───────────────────────────────────────────────────────
// Two things must be true at once here, and remark-math only knows about one
// of them: `$` is its inline delimiter, and in THIS app `$` is money first.

/** Code spans and fences are verbatim — CommonMark lets a single-backtick span
 *  cross line breaks, so the pattern mirrors the parser rather than assuming a
 *  line. Everything between these captures is prose, and only prose gets math
 *  prep: a regex like `/\[0\]/` in a code span must not become math. */
const CODE_SEGMENT = /(`{3,}[\s\S]*?(?:`{3,}|$)|`+[^`]*?`+)/g;

/** A `$` that directly precedes a digit is a price in this app: "$100" opens
 *  nothing. Measured without this guard, "Risk $100 on the entry, target
 *  $200" parsed as ONE inline math span and rendered as
 *  "Risk 100ontheentry,target100 on the entry, target 200" — the money
 *  vanished and the words fused. Not `$500.25`-shaped only: ANY digit. A `$`
 *  behind a backslash (already escaped) or another `$` (a `$$` pair) is left
 *  alone so display math and existing escapes survive. The cost is a formula
 *  that STARTS with a digit (`$0.5$`) stays literal — never the trade of
 *  losing a price. */
const protectMoney = (text: string): string => text.replace(/(?<![$\\])\$(?=\d)/g, '\\$');

/** `\[...\]` / `\(...\)` are KaTeX's own delimiters, but markdown eats the
 *  backslash before anyone can typeset them ("\(" renders as "("). Rewriting
 *  them onto `$` only when the body LOOKS like math keeps `\[2\]` — a bracket
 *  escape for a citation or an index — as the "2" it renders as today. */
const LOOKS_LIKE_LATEX = /[\\^_{}=]/;

const rewriteParenDelimiters = (text: string): string => text
    .replace(/\\\(([\s\S]*?)\\\)/g, (all, inner: string) => (
        LOOKS_LIKE_LATEX.test(inner) ? `$${inner}$` : all
    ))
    .replace(/\\\[([\s\S]*?)\\\]/g, (all, inner: string) => (
        LOOKS_LIKE_LATEX.test(inner) ? `$$${inner}$$` : all
    ));

/** A display formula written on ONE line — `$$R:R = …$$`, which is how most
 *  models emit it — parses as INLINE math here, so it typesets as a run-in
 *  span instead of the centered block the author meant. Giving the body its
 *  own lines sends micromark down the flow path. Only whole lines qualify
 *  (`$$` … `$$` with nothing after), so a trailing sentence can never be
 *  swallowed by an unclosed display block. */
const expandSingleLineDisplay = (text: string): string => text.replace(
    /^([ \t]*)\$\$([^\n]+?)\$\$[ \t]*$/gm,
    (all, indent: string, body: string) => (body.trim() ? `${indent}$$\n${body}\n${indent}$$` : all),
);

const prepareMath = (source: string): string => {
    let out = '';
    let cursor = 0;
    let match: RegExpExecArray | null;
    CODE_SEGMENT.lastIndex = 0;
    while ((match = CODE_SEGMENT.exec(source)) !== null) {
        out += rewriteParenDelimiters(protectMoney(source.slice(cursor, match.index)));
        out += match[0];
        cursor = match.index + match[0].length;
    }
    out += rewriteParenDelimiters(protectMoney(source.slice(cursor)));
    return expandSingleLineDisplay(out);
};

/** A formula the model botched renders as its own source in the error color —
 *  KaTeX's default is to THROW, and a throw inside `messages.map()` takes the
 *  whole bubble (or every later row) down with it. AI text is untrusted input
 *  for KaTeX too. */
const KATEX_OPTIONS = { throwOnError: false, errorColor: '#f6465d' };

interface MarkdownRendererProps {
  /** Markdown text to render. */
  content: string;
  /** True while actively streaming — splits completed top-level blocks into
   *  frozen memoized units and fades only the newly arrived trailing slice. */
  streaming?: boolean;
  /** Extra classes for the prose wrapper (e.g. text color overrides). */
  className?: string;
}

/**
 * Heavy markdown renderer (react-markdown + remark-gfm + KaTeX). Kept in its
 * own module so MarkdownContent can lazy-load it — this whole chunk (the
 * largest single dependency in the app, now including katex) is only fetched
 * on the first render of an AI message instead of being bundled into the
 * startup entry. ReactMarkdown escapes raw HTML by default, so AI output
 * can't inject markup; that escaping is pinned in tests/markdownRenderer.
 *
 * Math: `$…$`, `$$…$$` and the paren delimiters models emit are typeset.
 * `$` is also this app's currency symbol, so prepareMath arbitrates before
 * the parser sees the text — prices are never a formula.
 *
 * Typography: tighter paragraphs (my-3,
 * 1.65 line-height instead of my-4/leading-8), neutral zinc inline code
 * pills and blockquote borders (cyan is reserved for interactive links —
 * the monochrome doctrine), denser lists.
 */
const extractNodeText = (node: React.ReactNode): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
};

const CodeFenceBlock: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const [copied, setCopied] = useState(false);
  const child = React.isValidElement<{ className?: string; children?: React.ReactNode }>(children)
    ? children
    : null;
  const lang = parseCodeFenceLanguage(child?.props?.className);
  const rawCode = extractNodeText(child?.props?.children ?? children).replace(/\n$/, '');

  const handleCopy = (): void => {
    if (!rawCode) return;
    void copyText(rawCode).then(ok => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <div className="not-prose my-3.5 overflow-hidden rounded-card border border-hairline bg-surface-panel">
      <div className="flex items-center justify-between border-b border-hairline bg-surface-panel px-3.5 py-1.5">
        <span className="font-mono text-ui-2xs text-zinc-500">{lang ?? 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={copied ? 'Code copied' : 'Copy code block'}
          className="flex items-center gap-1 rounded-control px-1.5 py-0.5 text-ui-2xs text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-200"
        >
          {copied
            ? <><Check className={`h-3 w-3 ${toneClass('positive')}`} aria-hidden="true" /><span>Copied</span></>
            : <><Copy className="h-3 w-3" aria-hidden="true" /><span>Copy</span></>}
        </button>
      </div>
      <pre className="m-0 overflow-x-auto custom-scrollbar bg-surface-page px-4 py-3 text-ui-sm font-mono leading-[1.6] text-zinc-200 [&_code]:rounded-none [&_code]:border-0 [&_code]:bg-transparent [&_code]:p-0 [&_code]:whitespace-pre">
        {children}
      </pre>
    </div>
  );
};

const DRAWING_REF_PATTERN = /(#D\d+)\b/g;

const emitChartSpotlight = (shortId: string | null): void => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('august:chart-spotlight', { detail: { shortId } }));
};

const DrawingRefChip: React.FC<{ shortId: string }> = ({ shortId }) => (
  <span
    data-testid="drawing-ref-chip"
    data-drawing-ref={shortId}
    onMouseEnter={() => emitChartSpotlight(shortId)}
    onMouseLeave={() => emitChartSpotlight(null)}
    className="inline-flex cursor-pointer items-center rounded-[4px] border border-hairline bg-surface-panel px-1 py-0 font-mono text-[11px] leading-snug text-zinc-200 transition-colors hover:border-line hover:bg-zinc-800 hover:text-zinc-50"
  >
    {shortId}
  </span>
);

const decorateDrawingRefs = (nodes: React.ReactNode): React.ReactNode =>
  React.Children.map(nodes, (child, idx) => {
    if (typeof child !== 'string' || !DRAWING_REF_PATTERN.test(child)) {
      DRAWING_REF_PATTERN.lastIndex = 0;
      return child;
    }
    DRAWING_REF_PATTERN.lastIndex = 0;
    const parts = child.split(DRAWING_REF_PATTERN);
    return (
      <React.Fragment key={idx}>
        {parts.map((part, pIdx) =>
          /^#D\d+$/.test(part)
            ? <DrawingRefChip key={pIdx} shortId={part} />
            : part,
        )}
      </React.Fragment>
    );
  });

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [[rehypeKatex, KATEX_OPTIONS]] as unknown as React.ComponentProps<typeof ReactMarkdown>['rehypePlugins'];

const MARKDOWN_COMPONENTS: Components = {
  pre: ({ children }) => <CodeFenceBlock>{children}</CodeFenceBlock>,
  code: ({ className: codeClassName, children, ...props }) => {
    const isBlock = /language-/.test(String(codeClassName || ''));
    if (isBlock) {
      return (
        <code className="font-mono text-zinc-200" {...props}>{children}</code>
      );
    }
    const rawText = extractNodeText(children).trim();
    if (/^#D\d+$/.test(rawText)) {
      return <DrawingRefChip shortId={rawText} />;
    }
    return (
      <code
        {...props}
        className="rounded-[6px] break-inside-avoid border border-hairline bg-surface-panel px-1.5 py-0.5 font-mono text-[12.5px] text-zinc-200 whitespace-nowrap before:content-none after:content-none"
      >
        {children}
      </code>
    );
  },
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto overscroll-x-contain custom-scrollbar">
      <table className="w-max min-w-full text-left text-ui-sm border-collapse tabular-nums">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="whitespace-nowrap border-b border-zinc-700 bg-zinc-800 px-3 py-1.5 text-ui-caption font-medium text-zinc-200 text-left">{children}</th>
  ),
  td: ({ children }) => (
    <td className="border-b border-zinc-700/60 px-3 py-1.5 text-ui-caption text-zinc-300 align-middle leading-snug">{decorateDrawingRefs(children)}</td>
  ),
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-line pl-3.5 text-zinc-400 italic">{children}</blockquote>
  ),
  h1: ({ children }) => <h1 className="mt-5 mb-2.5 text-lg font-semibold text-zinc-100">{children}</h1>,
  h2: ({ children }) => <h2 className="mt-5 mb-2.5 text-ui-lg font-semibold text-zinc-100">{children}</h2>,
  h3: ({ children }) => <h3 className="mt-4 mb-2 text-ui-base font-semibold text-zinc-100">{children}</h3>,
  hr: () => <hr className="my-4 border-hairline" />,
  p: ({ children }) => <p className="my-3 leading-[1.65] text-zinc-300">{decorateDrawingRefs(children)}</p>,
  ul: ({ children }) => <ul className="my-3 list-disc space-y-1.5 pl-5 text-zinc-300 marker:text-zinc-600">{children}</ul>,
  ol: ({ children }) => <ol className="my-3 list-decimal space-y-1.5 pl-5 text-zinc-300 marker:text-zinc-600">{children}</ol>,
  li: ({ children }) => <li className="leading-[1.65]">{decorateDrawingRefs(children)}</li>,
  em: ({ children }) => <em className="italic text-zinc-200">{children}</em>,
  strong: ({ children }) => <strong className="font-bold text-zinc-50">{children}</strong>,
  a: ({ children, href }) => {
    // A `session_search` citation opens the original turn in-app; every other
    // link keeps leaving in a new window (see utils/turnCitation).
    const citation = parseTurnCitationHref(href);
    if (citation) {
      return (
        <button
          type="button"
          data-testid="turn-citation"
          data-turn-surface={citation.surface}
          onClick={() => openTurnCitation(citation)}
          title="Open the original turn"
          className="inline rounded-[4px] text-zinc-300 underline decoration-zinc-600 underline-offset-2 hover:text-zinc-100 hover:decoration-zinc-400"
        >
          {children}
        </button>
      );
    }
    return <a href={href} target="_blank" rel="noopener noreferrer" className="text-zinc-400 hover:text-zinc-300 underline">{children}</a>;
  },
};

const MemoMarkdownBlock = memo<{ content: string }>(({ content }) => (
  <ReactMarkdown
    remarkPlugins={REMARK_PLUGINS}
    rehypePlugins={REHYPE_PLUGINS}
    components={MARKDOWN_COMPONENTS}
  >
    {prepareMath(content)}
  </ReactMarkdown>
));

const StreamingMarkdownTail: React.FC<{ blockIndex: number; text: string }> = ({ blockIndex, text }) => {
  const chunkRef = useRef<{ blockIndex: number; chunks: StreamFadeChunk[] }>({
    blockIndex: -1,
    chunks: [],
  });

  if (!text) return null;

  if (canRenderPlainStreamingProse(text)) {
    const prev = chunkRef.current.blockIndex === blockIndex ? chunkRef.current.chunks : [];
    const nextChunks = appendStreamChunk(prev, text, Date.now());
    chunkRef.current = { blockIndex, chunks: nextChunks };
    return (
      <p className="my-3 whitespace-pre-wrap leading-[1.65] text-zinc-300">
        {nextChunks.map(chunk => (
          chunk.id === 0
            ? <React.Fragment key="prefix">{chunk.text}</React.Fragment>
            : <span key={chunk.id} className="motion-stream-chunk">{chunk.text}</span>
        ))}
      </p>
    );
  }

  chunkRef.current = { blockIndex: -1, chunks: [] };
  return (
    <div key={`tail-md-${blockIndex}`} className="motion-stream-chunk">
      <MemoMarkdownBlock content={text} />
    </div>
  );
};

const MarkdownRenderer: React.FC<MarkdownRendererProps> = ({ content, streaming = false, className }) => {
  const split = useMemo(
    () => (streaming ? splitStableMarkdownBlocks(content || '') : null),
    [content, streaming],
  );

  if (streaming && split) {
    return (
      <div className={`text-ui-base leading-[1.7] text-zinc-200 prose prose-invert prose-sm prose-code:before:content-none prose-code:after:content-none max-w-none ${className ?? ''}`}>
        {split.stableBlocks.map((block, idx) => (
          <MemoMarkdownBlock key={`sb-${idx}`} content={block} />
        ))}
        {split.activeTail && (
          <StreamingMarkdownTail blockIndex={split.stableBlocks.length} text={split.activeTail} />
        )}
      </div>
    );
  }

  return (
    <div className={`text-ui-base leading-[1.7] text-zinc-200 prose prose-invert prose-sm prose-code:before:content-none prose-code:after:content-none max-w-none ${className ?? ''}`}>
      <MemoMarkdownBlock content={content || ''} />
    </div>
  );
};

export default memo(MarkdownRenderer);
