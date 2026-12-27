import React, { useMemo, useState } from 'react';
import { stripTraceMarkers } from '../../utils/traceText';
import { pairToolRows, type ToolRowState } from '../../utils/turnStatus';
import { toolKindLabel, toolKindOf } from '../../utils/toolKinds';
import { KIND_GLYPH } from './toolKindIcons';
import { Check, ChevronRight, Copy } from './Icons';
import Disclosure from './Disclosure';
import { readToolPayload } from '../../services/trade/toolPayloadStore';
import { readToolArtifact } from '../../services/analysis/toolArtifactStore';
import { copyText } from '../../utils/clipboard';
import { formatToolPayload } from '../../utils/toolPayloadFormat';
import { DONE, TONE } from '../../utils/runStatus';

interface ToolActivityRowProps {
    /** Human-readable tool-event lines ("calling order book…", "order book · buy wall …"). */
    lines: string[];
    /** The answer this row belongs to is still streaming. */
    running?: boolean;
    className?: string;
    /** One id per line, in the same order. A row with an id opens to show what the tool really returned. */
    payloadIds?: string[];
}

/** From utils/turnStatus.ts, so that rows and status line read a line the same way. */
export type { ToolRowState };

export interface PairedToolRow {
    label: string;
    detail: string;
    state: ToolRowState;
}

/**
 * The icon shows whether the desk looked something up, worked something out or changed something (utils/toolKinds.ts).
 * Settings uses the same icons.
 */
export { KIND_GLYPH };

/**
 * One or more calls of the same tool in a row, shown as one line. Only calls directly after each other are joined, so
 * the order stays visible.
 */
interface ToolRowGroup {
    label: string;
    /** How many same-label calls this line stands for. */
    count: number;
    /** Each member's detail, in call order. */
    details: string[];
    /** Each member's state, in call order. */
    states: ToolRowState[];
    /** Each member's payload id, in call order. '' means that call kept none. */
    payloadIds: string[];
}

/** Pairs the start and the end of a call. In utils/turnStatus.ts, because status line and summary need it too. */
export { pairToolRows };

/**
 * What an opened row shows: the stored result, or else the one still in memory from this turn. If neither exists, the
 * row says so.
 */
interface PayloadBody {
    /** The text to render, or null when nothing was kept. */
    text: string | null;
    /** Why nothing was kept, when it wasn't. */
    refused: string | null;
}

const resolvePayload = (toolCallId: string): PayloadBody => {
    const persisted = readToolPayload(toolCallId);
    if (persisted && persisted.text) return { text: persisted.text, refused: null };
    const artifactId = persisted?.artifact;
    if (artifactId) {
        const page = readToolArtifact(artifactId, 0, 8000);
        // A failed read returns a text too, so only `ok` with content counts.
        if (page.ok && page.content) return { text: page.content, refused: null };
    }
    const kept = persisted?.kept;
    const total = persisted?.total;
    if (typeof kept === 'number' && typeof total === 'number' && total > kept) {
        return { text: null, refused: `full result not kept · ${(total - kept).toLocaleString()} chars` };
    }
    return { text: null, refused: 'full result not kept' };
};

/** One line such as `order book ×4`. Opened, it lists the result of every call. */
const ToolRowGroupView: React.FC<{ group: ToolRowGroup; running: boolean }> = ({ group, running }) => {
    const [open, setOpen] = useState(false);
    const expandable = group.payloadIds.some(id => !!id);
    const anyCalling = group.states.some(s => s === 'calling') && running;
    const anyFailed = group.states.some(s => s === 'failed');
    // The last call's result, next to the number.
    const detail = group.details[group.details.length - 1] ?? '';
    // What kind of step it was, for the icon, the tooltip and screen readers.
    const kind = toolKindOf(group.label).kind;
    const Glyph = KIND_GLYPH[kind];
    const kindName = toolKindLabel(kind);

    const line = (
        <div className="group/tool flex min-w-0 items-center gap-2 text-ui-caption leading-5 text-zinc-500" data-kind={kind}>
            {/* A new key per state, so that the icon appears with a small animation. Failures are red. */}
            {anyCalling ? (
                <span key="calling" className="h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-400 animate-pulse motion-reduce:animate-none" aria-hidden="true" />
            ) : (
                <span key={anyFailed ? 'failed' : 'done'} className="motion-settle inline-flex shrink-0">
                    <Glyph className={`h-3.5 w-3.5 shrink-0 ${anyFailed ? `${TONE.negative.mutedText}` : 'text-zinc-600'}`} aria-hidden="true" />
                </span>
            )}
            <span className={`min-w-0 ${detail ? 'shrink-0 max-w-full truncate' : 'break-words'} transition-colors group-hover/tool:text-zinc-200 ${anyCalling ? 'text-zinc-400' : anyFailed ? 'text-zinc-300' : 'text-zinc-300'}`}>
                {group.label}
            </span>
            {group.count > 1 && (
                <span className="shrink-0 tabular-nums text-zinc-500">×{group.count}</span>
            )}
            {anyCalling ? (
                <span className="motion-tool-shimmer min-w-0 truncate" title="calling…">calling…</span>
            ) : detail ? (
                <span key="detail" className="motion-value min-w-0 truncate text-zinc-500 transition-colors group-hover/tool:text-zinc-300" title={detail}>{detail}</span>
            ) : anyFailed ? (
                <span key="failed" className={`motion-value min-w-0 truncate ${TONE.negative.mutedText}`} title="failed">failed</span>
            ) : null}
            {expandable && (
                <ChevronRight
                    className={`ml-0.5 h-3 w-3 shrink-0 transition-transform duration-150 ease-[var(--ease-snappy)] ${
                        open ? 'rotate-90 text-zinc-300' : 'text-zinc-600 group-hover/tool:text-zinc-400'
                    }`}
                    aria-hidden="true"
                />
            )}
        </div>
    );

    const rowState = anyCalling ? 'calling' : anyFailed ? 'failed' : 'done';
    if (!expandable) return <div className="tool-row-static motion-tool-enter" data-testid="tool-row" data-state={rowState}>{line}</div>;

    return (
        <Disclosure
            className="tool-row motion-tool-enter"
            summaryClassName="tool-row-summary"
            bodyClassName="tool-row-body custom-scrollbar"
            testId="tool-row"
            detailsProps={{ 'data-fold-count': group.count, 'data-kind': kind, 'data-state': rowState }}
            open={open}
            onToggle={setOpen}
            label={`${group.label} (${kindName})${group.count > 1 ? ` ×${group.count}` : ''} — ${open ? 'collapse' : 'expand'}`}
            bodyProps={{ role: 'region', 'aria-label': `${group.label} output` }}
            summary={line}
        >
            {group.payloadIds.map((id, i) => (
                <ToolCallBody
                    key={`${id}-${i}`}
                    toolCallId={id}
                    label={group.label}
                    state={group.states[i] ?? 'done'}
                    detail={group.details[i] ?? ''}
                />
            ))}
        </Disclosure>
    );
};

const ToolCallBody: React.FC<{
    toolCallId: string;
    label: string;
    state: ToolRowState;
    detail: string;
}> = ({ toolCallId, label, state, detail }) => {
    const body = useMemo(() => (toolCallId ? resolvePayload(toolCallId) : null), [toolCallId]);
    const formatted = useMemo(() => (body?.text ? formatToolPayload(body.text) : null), [body]);
    const [showAll, setShowAll] = useState(false);
    const [copied, setCopied] = useState(false);
    const failed = state === 'failed';

    const onCopy = (): void => {
        if (!formatted?.text) return;
        void copyText(formatted.text).then(ok => {
            if (!ok) return;
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1400);
        });
    };

    return (
        <div className="space-y-2.5">
            <div className="space-y-1">
                <div className="tool-row-output-head">
                    <span className="tool-row-output-title">Request</span>
                </div>
                <pre className="tool-row-output">{label}{detail ? ` · ${detail}` : ''}</pre>
            </div>
            <div className="border-t border-hairline pt-2.5 space-y-1">
                <div className="tool-row-output-head">
                    <span className="tool-row-output-title">Response</span>
                    {formatted ? <span className="tool-row-output-lang">{formatted.language}</span> : null}
                    {failed && <span className="tool-row-output-lang tool-row-failed-chip">Failed</span>}
                    {formatted?.text && (
                        <button
                            type="button"
                            onClick={onCopy}
                            aria-label={copied ? 'Response copied' : 'Copy response payload'}
                            title={copied ? 'Copied' : 'Copy response'}
                            className="ml-auto flex items-center gap-1 rounded-control px-1.5 py-0.5 text-ui-2xs text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-200"
                        >
                            {copied
                                ? <><Check className={`h-3 w-3 ${DONE.text}`} aria-hidden="true" /><span>Copied</span></>
                                : <><Copy className="h-3 w-3" aria-hidden="true" /><span>Copy</span></>}
                        </button>
                    )}
                </div>
                {formatted?.text ? (
                    <>
                        <pre className="tool-row-output">{showAll ? formatted.text : formatted.preview}</pre>
                        {formatted.truncated && (
                            <button
                                type="button"
                                onClick={() => setShowAll(v => !v)}
                                className="mt-1 text-ui-2xs text-zinc-500 transition-colors hover:text-zinc-200"
                            >
                                {showAll ? 'Show less' : `Show all ${formatted.lineCount} lines`}
                            </button>
                        )}
                    </>
                ) : (
                    <p className="tool-row-refused">{body?.refused ?? 'full result not kept'}</p>
                )}
            </div>
        </div>
    );
};

/**
 * Joins calls of the same tool that directly follow each other. `payloadIds` belongs to the original lines, and the id
 * is on the line with the result, so every joined call keeps exactly one.
 */
const foldConsecutiveToolRows = (lines: string[], payloadIds: string[] = []): ToolRowGroup[] => {
    const rows = pairToolRows(lines);
    const groups: ToolRowGroup[] = [];
    for (const row of rows) {
        // The id is on the line with the result, not on the "calling" line.
        const id = row.sources.map(s => payloadIds[s] ?? '').find(v => !!v) ?? '';
        const prev = groups[groups.length - 1];
        if (prev && prev.label === row.label) {
            prev.count += 1;
            prev.details.push(row.detail);
            prev.states.push(row.state);
            prev.payloadIds.push(id);
            continue;
        }
        groups.push({
            label: row.label,
            count: 1,
            details: [row.detail],
            states: [row.state],
            payloadIds: [id],
        });
    }
    return groups;
};

/** Older runs wrote parallel calls into one line. It is split only when every part is a call. */
const expandLine = (raw: string): string[] => {
    const line = stripTraceMarkers(raw ?? '').trim();
    if (!line) return [];
    const segments = line.split(' · ').map(s => s.trim());
    if (segments.length > 1 && segments.every(s => /^calling /i.test(s))) return segments;
    return [line];
};

/**
 * The tools of a turn, one row per call. A row changes in place from "calling…" to its result. Markdown signs are
 * removed.
 */
const ToolActivityRow: React.FC<ToolActivityRowProps> = ({ lines, running = false, className = '', payloadIds }) => {
    const expanded = lines.flatMap(expandLine);
    const groups = foldConsecutiveToolRows(expanded, payloadIds ?? []);
    if (groups.length === 0) return null;
    return (
        <div
            className={`tool-activity-list ${className}`.trim()}
            data-testid="tool-activity"
            data-state={running ? 'running' : 'ok'}
        >
            {groups.map((group, i) => (
                <ToolRowGroupView key={`${group.label}-${i}`} group={group} running={running} />
            ))}
        </div>
    );
};

export default React.memo(ToolActivityRow);
