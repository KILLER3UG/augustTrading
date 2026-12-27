import React, { useMemo, useState } from 'react';
import type { PaperReceipt } from '../../../services/paper/paperCore';
import { getActiveUsername } from '../../../utils/activeUser';
import { computeLineDiff, extractReceiptBeforeAfter } from '../../../utils/lineDiffCore';
import { TONE } from '../../../utils/runStatus';
import { useRetainOnClose } from './useRetainOnClose';
import { canUndo, readWriteRows, undoWrite, type WriteRow } from './writeReceipts';

const ViewButton: React.FC<{ label: string; kind: string; why: string; open: boolean; onToggle: () => void }> = ({
    label, kind, why, open, onToggle,
}) => (
    <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        title={why}
        data-testid={`write-receipt-view-${kind}`}
        onClick={onToggle}
        className="h-6 shrink-0 rounded-control px-2 text-ui-2xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
    >
        View
    </button>
);

const Drawer: React.FC<{ open: boolean; children: React.ReactNode }> = ({ open, children }) => (
    <div className="motion-collapse-grid" data-open={open ? 'true' : 'false'} aria-hidden={!open}>
        <div>{useRetainOnClose(open, open && children)}</div>
    </div>
);

/** One line for each thing that happened to the paper account. No undo. */
const PaperRow: React.FC<{ row: WriteRow }> = ({ row }) => {
    const [open, setOpen] = useState(false);
    const receipt = row.receipt as PaperReceipt | null;
    const eventLines = (receipt?.events ?? [])
        .map(event => event?.line)
        .filter((line): line is string => typeof line === 'string' && line.length > 0);
    const shown = eventLines.length > 0
        ? eventLines
        : [receipt?.error ?? receipt?.reason ?? receipt?.message ?? 'Paper receipt'];
    const why = row.clipped
        ? 'Result was clipped — view the stored excerpt.'
        : row.missing
            ? 'No stored receipt payload — view what the transcript kept.'
            : 'Open the full paper receipt.';
    return (
        <div className="motion-tool-enter">
            {shown.map((line, i) => (
                <div
                    key={i}
                    data-testid="write-receipt-row"
                    data-kind="paper"
                    className="flex items-center gap-2 rounded-control bg-surface-panel/50 px-2 py-1 text-ui-dense leading-5 text-zinc-500"
                >
                    <span className="shrink-0 text-zinc-400">Paper</span>
                    <span className="min-w-0 flex-1 truncate" title={line}>{line}</span>
                </div>
            ))}
            <div className="flex justify-end">
                <ViewButton label="View paper receipt" kind="paper" why={why} open={open} onToggle={() => setOpen(on => !on)} />
            </div>
            <Drawer open={open}>
                <pre
                    data-testid="write-receipt-detail-paper"
                    className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-control bg-surface-panel/50 px-2 py-1 font-mono text-ui-2xs leading-4 text-zinc-500"
                >
                    {JSON.stringify(receipt ?? { note: why }, null, 2)}
                </pre>
            </Drawer>
        </div>
    );
};

/** What changed, line by line, or the whole receipt. */
const ReceiptDetail: React.FC<{ row: WriteRow; note: string; raw: boolean; setRaw: React.Dispatch<React.SetStateAction<boolean>> }> = ({
    row, note, raw, setRaw,
}) => {
    const pair = row.kind === 'paper' ? null : extractReceiptBeforeAfter(row.kind, row.receipt);
    const diff = pair ? computeLineDiff(pair.before, pair.after) : null;
    const showRaw = raw || !diff || diff.lines.length === 0;
    return (
        <div
            data-testid={`write-receipt-detail-${row.kind}`}
            className="mt-1 overflow-hidden rounded-control border border-hairline bg-surface-page/90"
        >
            {diff && diff.lines.length > 0 && (
                <div className="flex items-center justify-between gap-2 border-b border-hairline bg-surface-panel/50 px-2 py-1 font-figure text-ui-2xs text-zinc-400">
                    <span className="tabular-nums">
                        <span className={TONE.positive.text}>+{diff.added}</span>
                        {' / '}
                        <span className={TONE.negative.text}>-{diff.removed}</span>
                    </span>
                    <button
                        type="button"
                        data-testid="receipt-diff-raw-toggle"
                        onClick={() => setRaw(on => !on)}
                        className="h-6 rounded-control px-2 text-ui-2xs text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                    >
                        {showRaw ? 'Show diff' : 'Raw JSON'}
                    </button>
                </div>
            )}
            {!showRaw && diff ? (
                <div
                    data-testid="receipt-line-diff"
                    className="max-h-48 overflow-auto py-1 font-figure text-ui-2xs leading-4"
                >
                    {diff.lines.map((ln, idx) => (
                        <div
                            key={idx}
                            className={`whitespace-pre-wrap break-words px-2 py-0.5 ${
                                ln.kind === 'added'
                                    ? `${TONE.positive.surface} ${TONE.positive.softText}`
                                    : ln.kind === 'removed'
                                        ? `${TONE.negative.surface} ${TONE.negative.softText}`
                                        : 'text-zinc-500'
                            }`}
                        >
                            <span className="mr-1.5 inline-block w-3 select-none opacity-75">
                                {ln.kind === 'added' ? '+' : ln.kind === 'removed' ? '-' : ' '}
                            </span>
                            {ln.text || ' '}
                        </div>
                    ))}
                </div>
            ) : (
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words px-2 py-1.5 font-mono text-ui-2xs leading-4 text-zinc-500">
                    {JSON.stringify(row.receipt ?? { note }, null, 2)}
                </pre>
            )}
        </div>
    );
};

const WriteRowView: React.FC<{ row: WriteRow; onNote: (note: string) => void }> = ({ row, onNote }) => {
    const [undone, setUndone] = useState(false);
    const [open, setOpen] = useState(false);
    const [raw, setRaw] = useState(false);
    const why = row.clipped
        ? 'Result was clipped — no undo snapshot was kept. View the stored excerpt.'
        : row.missing
            ? 'No stored receipt payload — undo is unavailable. View what the transcript kept.'
            : 'Open the full receipt bytes.';

    const undo = async (): Promise<void> => {
        try {
            const result = await undoWrite(row, getActiveUsername());
            onNote(result.note);
            if (!result.ok) return;
            setUndone(true);
            window.dispatchEvent(new Event('august-memory-refresh'));
        } catch (e) {
            onNote(e instanceof Error ? e.message : String(e));
        }
    };

    return (
        <div className="motion-tool-enter">
            <div
                data-testid="write-receipt-row"
                data-kind={row.kind}
                className="flex items-center gap-2 rounded-control bg-surface-panel/50 px-2 py-1 text-ui-dense leading-5 text-zinc-500"
            >
                <span className="shrink-0 text-zinc-400">
                    {row.kind === 'memory' ? 'Memory' : row.kind === 'memory_dream' ? 'Dream' : 'Skill'}
                </span>
                <span className="min-w-0 flex-1 truncate" title={row.label}>{row.label}</span>
                {undone ? (
                    <span className="shrink-0 text-ui-2xs text-zinc-600">Undone</span>
                ) : canUndo(row) ? (
                    <button
                        type="button"
                        aria-label={`Undo ${row.kind} write to ${row.label}`}
                        title="Undo this write and refuse the same suggestion later"
                        data-testid={`write-receipt-undo-${row.kind}`}
                        onClick={() => void undo()}
                        className="h-6 shrink-0 rounded-control px-2 text-ui-2xs font-bold text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-50"
                    >
                        Undo
                    </button>
                ) : (
                    <span className="shrink-0 text-ui-2xs text-zinc-600" title={why}>View only</span>
                )}
                <ViewButton label={`View ${row.kind} receipt for ${row.label}`} kind={row.kind} why={why} open={open} onToggle={() => setOpen(on => !on)} />
            </div>
            <Drawer open={open}>
                <ReceiptDetail row={row} note={why} raw={raw} setRaw={setRaw} />
            </Drawer>
        </div>
    );
};

export const WriteReceiptRows: React.FC<{ toolIds: string[] }> = ({ toolIds }) => {
    const [note, setNote] = useState<string | null>(null);
    const rows = useMemo(() => readWriteRows(toolIds), [toolIds]);
    if (rows.length === 0) return null;
    return (
        <div className="space-y-1" data-testid="write-receipt-rows">
            {rows.map(row => (row.kind === 'paper'
                ? <PaperRow key={row.key} row={row} />
                : <WriteRowView key={row.key} row={row} onNote={setNote} />))}
            {note && (
                <p data-testid="write-receipt-note" role="status" className="text-ui-2xs leading-4 text-zinc-500">{note}</p>
            )}
        </div>
    );
};
