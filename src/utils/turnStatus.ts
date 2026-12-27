/**
 * What a turn is doing, read from its tool lines. The status line and the rows below it use the same reader, so they
 * can't disagree.
 */

import { stripTraceMarkers } from './traceText';
import { toolKindOf } from './toolKinds';

/**
 * Notes that August writes between the tool lines. They stay visible, but they are no tool calls. A new kind of note
 * must be added here.
 */
const HARNESS_NOTICE_PREFIXES = [
    'desk guard',
    'thinking hit the round',
    'tool syntax',
    'Compacted ',
    'CONTEXT FULL',
    'CONTEXT WINDOW TOO SMALL',
    'OUTPUT BUDGET',
    'FULL ANALYSIS, NOTHING LOOKED UP',
    'NOTHING WAS LOOKED UP',
    'THE PROVIDER STOPPED EARLY',
    'TOOL FAILURE',
    'UNGROUNDED CLAIM',
    'CHART NOT UPDATED',
    'ALERT NOT SET',
    'PLAUSIBILITY CHECK',
];

export const isHarnessNoticeLine = (raw: string): boolean => {
    const line = stripTraceMarkers(raw ?? '').trim();
    return HARNESS_NOTICE_PREFIXES.some(prefix => line.startsWith(prefix));
};

/** Read from the text of the line. It is stored nowhere else. */
export type ToolRowState = 'calling' | 'done' | 'failed';

interface ParsedToolLine {
    /** Such as "order book". */
    label: string;
    /** Such as "ETHUSDT · buy wall $1.2M @ 94.8k". */
    detail: string;
    state: ToolRowState;
}

/** Null for an empty line. The label ends at the first ` · `. */
export const parseToolLine = (raw: string): ParsedToolLine | null => {
    const line = stripTraceMarkers(raw ?? '').trim();
    if (!line) return null;
    const calling = /^calling\s+(.+?)(…|$)/i.exec(line);
    if (calling) {
        const label = calling[1].trim();
        return label ? { label, detail: '', state: 'calling' } : null;
    }
    const sep = line.indexOf(' · ');
    const label = (sep > 0 ? line.slice(0, sep) : line).trim();
    if (!label) return null;
    const rest = sep > 0 ? line.slice(sep + 3).trim() : '';
    const failed = /(^| · )failed$/i.test(rest);
    return {
        label,
        detail: failed ? rest.replace(/ ·? failed$/i, '') : rest,
        state: failed ? 'failed' : 'done',
    };
};

/** The work of the last tool, such as "Reading the chart". Null before anything has happened. */
export const turnActivityLabel = (lines: string[], hasReasoning: boolean): string | null => {
    let last: ParsedToolLine | null = null;
    for (const raw of lines ?? []) {
        if (isHarnessNoticeLine(raw)) continue;
        const parsed = parseToolLine(raw);
        if (parsed) last = parsed;
    }
    if (last) {
        // An unknown tool keeps its label.
        return toolKindOf(last.label).activity || last.label;
    }
    return hasReasoning ? 'Thinking' : null;
};

/**
 * A call together with its result. `sources` are the places of both in the list of lines: the stored result hangs on
 * the second one.
 */
export interface PairedToolRow {
    label: string;
    detail: string;
    state: ToolRowState;
    sources: number[];
}

/**
 * Joins each call with its result, by label and in order. A result without a call gets its own row, and so does a call
 * without a result. One row is one call, so count rows and not lines.
 */
export const pairToolRows = (lines: string[]): PairedToolRow[] => {
    const rows: PairedToolRow[] = [];
    const open = new Map<string, PairedToolRow[]>();
    lines.forEach((raw, index) => {
        const parsed = parseToolLine(raw);
        if (!parsed) return;
        if (parsed.state === 'calling') {
            const row = { label: parsed.label, detail: parsed.detail, state: parsed.state, sources: [index] };
            const queue = open.get(row.label) ?? [];
            queue.push(row);
            open.set(row.label, queue);
            rows.push(row);
            return;
        }
        const queue = open.get(parsed.label);
        if (queue && queue.length > 0) {
            const row = queue.shift()!;
            row.state = parsed.state;
            row.detail = parsed.detail;
            row.sources.push(index);
        } else {
            rows.push({ label: parsed.label, detail: parsed.detail, state: parsed.state, sources: [index] });
        }
    });
    return rows;
};
