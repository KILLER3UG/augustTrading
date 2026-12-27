/** Exports: the trades as CSV or as a page to print, and the chats as CSV or Markdown. */

import { LoggedTrade, TradeOutcome, Conversation, Message } from '../types';
import { countedOutcome, countedOutcomeText, countedR } from './countedResult';
import { phtDayKey, phtDayYear, phtFullStamp } from './timezone';
import { plannedRiskRewardFromAnalysis } from './riskReward';
import { humanHoldingDuration } from '../services/paper/paperExcursion';
import { trainingRecordFor } from './trainingRecord';
export { trainingRecordFor };

const dateStamp = (): string => phtDayKey();

export function downloadBlob(content: string, filename: string, type: string): void {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Escape a value for CSV (quoted, embedded quotes doubled). */
export const csvCell = (value: unknown): string =>
    `"${String(value ?? '').replace(/"/g, '""')}"`;

/**
 * Export the trade log as a CSV file (Excel/Sheets friendly).
 */
export const exportTradesCSV = (trades: LoggedTrade[]): void => {
    const header = [
        'Date', 'Coin', 'Direction', 'Outcome', 'Entry', 'Stop Loss', 'Take Profits',
        'R:R', 'Leverage', 'Profit ($)', 'Profit (%)', 'Realized R', 'Gross ($)',
        'Fees ($)', 'Funding ($)', 'Best MFE (%)', 'Worst MAE (%)', 'Exit Reason',
        'Held', 'Regime', 'Session', 'Family', 'Strategy', 'Confidence', 'Thesis', 'Post-Mortem',
    ];
    /** Some older rows have no analysis. They are exported with empty cells, not left out. */
    const MISSING_PLAN = {} as LoggedTrade['analysis'];
    const rows = trades.map(t => {
        const a = t.analysis ?? MISSING_PLAN;
        const p = t.paper;
        const rr = plannedRiskRewardFromAnalysis(a);
        const held = p ? (humanHoldingDuration(p.openedAt, p.closedAt) ?? '') : '';
        return [
            t.timestamp,
            a.coinName || '',
            a.direction || '',
            countedOutcomeText(t),
            a.entryPoints?.[0]?.price || '',
            a.stopLoss || '',
            (a.takeProfit || []).map(tp => tp.price).join(' / '),
            rr !== undefined ? rr.toFixed(2) : '',
            t.leverage ?? '',
            t.pnlAmount ?? '',
            t.pnlPercent ?? '',
            countedR(t) ?? '',
            p?.grossPnlUsd ?? '',
            p?.feesUsd ?? '',
            p?.fundingPaidUsd ?? '',
            t.maxFavorableExcursion ?? '',
            t.maxAdverseExcursion ?? '',
            p?.exitReason ?? '',
            held,
            t.marketRegime ?? p?.entryContext?.regime ?? '',
            p?.entryContext?.sessionUtc ?? '',
            a.detectedPatternFamily || '',
            a.strategy === 'paper_broker_simulation' ? '' : (a.strategy || ''),
            a.confidence || '',
            (p?.thesis || '').slice(0, 300),
            (t.postMortem || '').slice(0, 300),
        ];
    });
    const csv = [header, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n');
    downloadBlob(csv, `august-trades-${dateStamp()}.csv`, 'text/csv;charset=utf-8;');
};

/** Names and strategies can come from a model and contain HTML. */
const escapeHtml = (value: unknown): string => {
    const str = value === null || value === undefined ? '' : String(value);
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
};

/**
 * The trades as a page to print or save as PDF. On the web it opens in a new tab; the desktop app doesn't allow that,
 * so it downloads the file.
 */
export const exportTradesHTML = (trades: LoggedTrade[]): void => {
    const completed = trades.filter(t => [TradeOutcome.WIN, TradeOutcome.LOSS].includes(countedOutcome(t)));
    const wins = completed.filter(t => countedOutcome(t) === TradeOutcome.WIN).length;
    const losses = completed.length - wins;
    const winRate = completed.length > 0 ? Math.round((wins / completed.length) * 100) : 0;
    const priced = trades.filter(t => typeof t.pnlAmount === 'number');
    const totalPnl = priced.reduce((sum, t) => sum + (t.pnlAmount as number), 0);
    const grossWin = trades.filter(t => countedOutcome(t) === TradeOutcome.WIN).reduce((s, t) => s + (t.pnlAmount || 0), 0);
    const grossLoss = Math.abs(trades.filter(t => countedOutcome(t) === TradeOutcome.LOSS).reduce((s, t) => s + (t.pnlAmount || 0), 0));
    const profitFactor = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : (grossWin > 0 ? '∞' : '—');
    const factorLabel = priced.length > 0 && priced.length < trades.length
        ? `Profit factor (${priced.length}/${trades.length})`
        : 'Profit factor';

    const rows = trades.map(t => {
        const a = t.analysis ?? ({} as LoggedTrade['analysis']);
        return `
        <tr>
            <td>${phtDayYear(t.timestamp)}</td>
            <td>${escapeHtml(a.coinName) || '—'}</td>
            <td>${escapeHtml(a.direction) || '—'}</td>
            <td>${escapeHtml(countedOutcomeText(t))}</td>
            <td>${escapeHtml(a.entryPoints?.[0]?.price) || '—'}</td>
            <td>${escapeHtml(a.stopLoss) || '—'}</td>
            <td>${escapeHtml((a.takeProfit || []).map(tp => tp.price).join(' / ')) || '—'}</td>
            <td>${escapeHtml(t.leverage) || '—'}x</td>
            <td>${(() => {
                const hasAmt = typeof t.pnlAmount === 'number' && Number.isFinite(t.pnlAmount);
                const hasPct = typeof t.pnlPercent === 'number' && Number.isFinite(t.pnlPercent);
                const amt = hasAmt ? `${(t.pnlAmount as number) > 0 ? '+' : (t.pnlAmount as number) < 0 ? '-' : ''}$${Math.abs(t.pnlAmount as number).toFixed(2)}` : '';
                const pct = hasPct ? `${(t.pnlPercent as number) > 0 ? '+' : (t.pnlPercent as number) < 0 ? '-' : ''}${Math.abs(t.pnlPercent as number).toFixed(2)}%` : '';
                return hasAmt && hasPct ? `${amt} (${pct})` : (amt || pct || '—');
            })()}</td>
            <td>${escapeHtml(a.detectedPatternFamily) || '—'}</td>
            <td>${escapeHtml(a.strategy === 'paper_broker_simulation' ? '' : a.strategy) || '—'}</td>
        </tr>`;
    }).join('');

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>August Trading — Trade Report</title>
<style>
  :root { color-scheme: light; }
  body { font-family: 'Segoe UI', system-ui, sans-serif; color: #141416; margin: 2rem auto; max-width: 1100px; padding: 0 1.5rem; }
  h1 { font-size: 1.4rem; margin-bottom: .25rem; }
  .sub { color: #717171; font-size: .85rem; margin-bottom: 1.5rem; }
  .stats { display: flex; gap: 1rem; flex-wrap: wrap; margin-bottom: 1.5rem; }
  .stat { border: 1px solid #d9d9d9; border-radius: 8px; padding: .6rem 1rem; min-width: 110px; }
  .stat b { display: block; font-size: 1.2rem; }
  .stat span { font-size: .7rem; color: #717171; text-transform: uppercase; letter-spacing: .05em; }
  table { width: 100%; border-collapse: collapse; font-size: .8rem; }
  th, td { border-bottom: 1px solid #ececec; padding: .45rem .5rem; text-align: left; }
  th { background: #eaeaec; font-size: .7rem; text-transform: uppercase; letter-spacing: .04em; color: #717171; }
  tr:nth-child(even) td { background: #f7f7f7; }
  @media print { body { margin: 0; } }
</style>
</head>
<body>
  <h1>Trading Journal — Report</h1>
  <div class="sub">Generated ${phtFullStamp(Date.now())} · ${trades.length} trades (${wins} W / ${losses} L)</div>
  <div class="stats">
    <div class="stat"><b>${winRate}%</b><span>Win rate</span></div>
    <div class="stat"><b>${priced.length > 0 ? `${totalPnl >= 0 ? '+' : ''}${totalPnl.toFixed(2)}${priced.length < trades.length ? ` (${priced.length}/${trades.length})` : ''}` : 'not captured'}</b><span>Net PnL (USD)</span></div>
    <div class="stat"><b>${profitFactor}</b><span>${factorLabel}</span></div>
    <div class="stat"><b>${trades.length}</b><span>Trades</span></div>
  </div>
  <table>
    <thead><tr><th>Date</th><th>Coin</th><th>Dir</th><th>Outcome</th><th>Entry</th><th>SL</th><th>TPs</th><th>Lev</th><th>PnL</th><th>Family</th><th>Strategy</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`;

    const onDesktop = typeof window !== 'undefined'
        && !!(window as { electronAPI?: { isElectron?: boolean } }).electronAPI?.isElectron;
    if (onDesktop) {
        downloadBlob(html, `august-trades-${dateStamp()}.html`, 'text/html;charset=utf-8');
        return;
    }
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

/** One line per trade for training, without anything that was only known later (utils/trainingRecord.ts). */
export const exportTrainingDataJSONL = (trades: LoggedTrade[]): void => {
    const body = trades.map(t => JSON.stringify(trainingRecordFor(t))).join('\n');
    downloadBlob(`${body}${body ? '\n' : ''}`, `august-training-data-${dateStamp()}.jsonl`, 'application/x-ndjson');
};

/* Chats. `messageRecord` decides what belongs to a message, and both formats use it, so they always have the same
   content. */

/** One message, flattened to the fields BOTH transcript formats carry. */
interface MessageRecord {
    chat: string;
    chatId: string;
    at: string;
    role: string;
    speaker: string;
    model: string;
    effort: string;
    text: string;
    reasoning: string;
    tools: string;
    toolPayloads: string;
    actions: string;
    entry: string;
    stop: string;
    targets: string;
    probability: string;
    promptTokens: string;
    completionTokens: string;
    costUsd: string;
    skills: string;
    images: number;
    planId: string;
    error: string;
    wireAudit: string;
}

const stampOf = (iso: string | undefined, fallback: number): string => {
    const t = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(t) ? new Date(t).toISOString().replace('T', ' ').slice(0, 16) : new Date(fallback).toISOString();
};

/** A missing number stays empty; it isn't 0. */
const num = (v: number | undefined): string => (typeof v === 'number' ? String(v) : '');

/** What a message contains. There is no "interrupted" column, because only entries of the dock know that. */
const messageRecord = (m: Message, chatTitle: string, chatId: string, at: number): MessageRecord => {
    const a = m.analysis;
    return {
        chat: chatTitle,
        chatId,
        at: stampOf(m.createdAt, at),
        role: String(m.role ?? ''),
        // The bot's name, or empty when it isn't known.
        speaker: m.botId ?? m.dmEnvelope?.fromName ?? '',
        model: Object.values(m.modelsUsed ?? {}).filter(Boolean).join(' / '),
        effort: m.runStats?.effort ?? '',
        text: m.text ?? '',
        // One part per provider, each with its name.
        reasoning: Object.entries(m.thoughtProcesses ?? {})
            .filter(([, t]) => !!t && t.trim())
            .map(([p, t]) => (Object.keys(m.thoughtProcesses ?? {}).length > 1 ? `[${p}]\n${t}` : t))
            .join('\n\n'),
        tools: (m.toolEvents ?? []).join('\n'),
        toolPayloads: (m.toolIds ?? []).filter(Boolean).join(' / '),
        actions: (m.toolActions ?? []).map(x => `${x.tool}${x.ok ? '' : ' (FAILED)'}`).join('\n'),
        entry: a?.entryPoints?.[0]?.price ?? '',
        stop: a?.stopLoss ?? '',
        targets: (a?.takeProfit ?? []).map(tp => tp.price).filter(Boolean).join(' / '),
        probability: typeof a?.probability === 'number' ? `${a.probability}%` : '',
        promptTokens: num(m.runStats?.promptTokens),
        completionTokens: num(m.runStats?.completionTokens),
        costUsd: num(m.runStats?.costUsd),
        skills: (m.injectedSkills ?? []).join(', '),
        images: m.images?.length ?? 0,
        planId: m.planId ?? '',
        error: m.error ?? '',
        // As it was stored.
        wireAudit: m.wireAudit?.length ? JSON.stringify(m.wireAudit) : '',
    };
}

/**
 * All messages, the oldest chat first, then the dock's own sessions. The caller passes only sessions without a
 * conversation, or some would be there twice.
 */
const flattenChats = (conversations: Conversation[], dock: DockChatInput[] = []): MessageRecord[] => {
    const ordered = [...(conversations ?? [])].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
    const out: MessageRecord[] = [];
    for (const c of ordered) {
        const title = c.title?.trim() || 'Untitled chat';
        for (const m of c.messages ?? []) out.push(messageRecord(m, title, c.id, c.timestamp ?? Date.now()));
    }
    for (const c of [...(dock ?? [])].sort((a, b) => a.at - b.at)) {
        for (const e of c.entries ?? []) out.push(dockRecord(e, c));
    }
    return out;
};

interface TranscriptExportSummary { chats: number; messages: number }

/** A session that exists only in the dock. The caller passes these, because this file must not depend on a service. */
interface DockEntryInput {
    at?: number;
    role: string;
    speaker?: string;
    text: string;
    reasoning?: string;
    tools?: string[];
    toolIds?: string[];
    error?: string;
    image?: string;
    notice?: boolean;
    effort?: string;
    workedMs?: number;
    actions?: Array<{ tool: string; ok: boolean }>;
}

interface DockChatInput {
    id: string;
    title: string;
    at: number;
    model?: string;
    entries: DockEntryInput[];
}

const dockRecord = (e: DockEntryInput, c: DockChatInput): MessageRecord => ({
    chat: c.title?.trim() || 'Untitled chat',
    chatId: c.id,
    at: c.at ? new Date(c.at).toISOString().replace('T', ' ').slice(0, 16) : '',
    role: e.notice ? 'notice' : e.role,
    speaker: e.speaker ?? '',
    // The session's model; a dock entry doesn't store its own.
    model: c.model ?? '',
    effort: e.effort ?? '',
    text: e.text ?? '',
    reasoning: e.reasoning ?? '',
    tools: (e.tools ?? []).join('\n'),
    toolPayloads: (e.toolIds ?? []).filter(Boolean).join(' / '),
    actions: (e.actions ?? []).map(x => `${x.tool}${x.ok ? '' : ' (FAILED)'}`).join('\n'),
    entry: '', stop: '', targets: '', probability: '',
    promptTokens: '', completionTokens: '',
    costUsd: '',
    skills: '',
    images: e.image ? 1 : 0,
    planId: '',
    error: e.error ?? '',
    wireAudit: '',
});

const TRANSCRIPT_COLUMNS: Array<keyof MessageRecord> = [
    'chat', 'chatId', 'at', 'role', 'speaker', 'model', 'effort', 'text', 'reasoning',
    'tools', 'toolPayloads', 'actions', 'entry', 'stop', 'targets', 'probability',
    'promptTokens', 'completionTokens', 'costUsd', 'skills', 'images', 'planId',
    'error', 'wireAudit',
];

/** One row per message. */
export const exportMessagesCSV = (conversations: Conversation[], dock: DockChatInput[] = []): TranscriptExportSummary => {
    const rows = flattenChats(conversations, dock);
    const header = TRANSCRIPT_COLUMNS.map(c => c.replace(/^([a-z])/, (_s, ch) => ch.toUpperCase()));
    const csv = [header, ...rows.map(r => TRANSCRIPT_COLUMNS.map(c => r[c]))]
        .map(line => line.map(csvCell).join(','))
        .join('\r\n');
    downloadBlob(csv, `august-messages-${dateStamp()}.csv`, 'text/csv;charset=utf-8;');
    return { chats: new Set(rows.map(r => r.chatId)).size, messages: rows.length };
};

/** As a quote, so that signs in the text don't change the document. */
const quoted = (text: string): string =>
    text.split('\n').map(l => `> ${l}`).join('\n');

/** The chats as readable text. */
export const exportMessagesMarkdown = (conversations: Conversation[], dock: DockChatInput[] = []): TranscriptExportSummary => {
    const rows = flattenChats(conversations, dock);
    const byChat = new Map<string, MessageRecord[]>();
    for (const r of rows) {
        const list = byChat.get(r.chatId) ?? [];
        list.push(r);
        byChat.set(r.chatId, list);
    }
    const parts: string[] = [`# August — conversation export`, ``, `_${rows.length} messages across ${byChat.size} chats · exported ${new Date().toISOString()}_`, ``];
    for (const [chatId, list] of byChat) {
        parts.push(`## ${list[0].chat}`, ``, `_${list[0].at} · \`${chatId}\`_`, ``);
        for (const r of list) {
            const who = r.role === 'user' ? 'You' : (r.speaker || 'desk');
            const meta = [r.model, r.effort && `tier ${r.effort}`, r.error && 'FAILED']
                .filter(Boolean).join(' · ');
            parts.push(`### ${who}${meta ? ` — ${meta}` : ''}`, ``);
            if (r.text) parts.push(r.text, ``);
            if (r.images) parts.push(`_${r.images} image(s) attached — not included in this export; they live in the profile backup._`, ``);
            if (r.entry || r.stop || r.targets || r.probability) {
                parts.push(`**Plan** — entry ${r.entry || '—'} · stop ${r.stop || '—'} · targets ${r.targets || '—'} · probability ${r.probability || '—'}`, ``);
            }
            if (r.actions) parts.push(`**Side effects**`, ...r.actions.split('\n').map(l => `- ${l}`), ``);
            if (r.tools) {
                parts.push(`**Tool trail** (${r.tools.split('\n').length} lines)`, ...r.tools.split('\n').map(l => `- ${l}`), ``);
            }
            if (r.reasoning) parts.push(`<details><summary>Reasoning (${r.reasoning.length} chars)</summary>`, ``, quoted(r.reasoning), ``, `</details>`, ``);
            if (r.wireAudit) parts.push(`<details><summary>Wire audit</summary>`, ``, quoted(r.wireAudit), ``, `</details>`, ``);
            if (r.skills) parts.push(`_Skills shown to the model: ${r.skills}_`, ``);
            if (r.promptTokens || r.costUsd) {
                parts.push(`_${[r.promptTokens && `prompt ${r.promptTokens}`, r.completionTokens && `completion ${r.completionTokens}`, r.costUsd && `cost $${r.costUsd}`].filter(Boolean).join(' · ')}_`, ``);
            }
        }
    }
    downloadBlob(parts.join('\n'), `august-messages-${dateStamp()}.md`, 'text/markdown;charset=utf-8;');
    return { chats: byChat.size, messages: rows.length };
};
