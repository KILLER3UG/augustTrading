import type { ToolAction } from '../../../types/message';
import { findClipIn, isDataUnavailable } from '../../../utils/harnessMarks';
import { ACTIONABLE_TOOL_META, ACTIONABLE_TOOLS, TOOL_LABELS, toolLabel } from '../../../utils/toolKinds';
import { asString } from './internal';
import type { DeskToolResult } from './types';

/** Turns a tool result into the short lines that the chat shows. */

export { TOOL_LABELS, toolLabel };

type JsonObject = Record<string, unknown>;
type ActionText = Partial<Pick<ToolAction, 'label' | 'review' | 'verb'>>;

const MEMORY_INDEX = 'your memory index';
const SKILL_VERBS = new Map<unknown, string>([['create', 'created'], ['archive', 'archived'], ['unarchive', 'restored']]);

const remembered = (r: JsonObject): ActionText => ({ label: `${r.kind ?? 'memory'}/${r.slug ?? 'entry'}`, review: MEMORY_INDEX });
const forgotten = (r: JsonObject): ActionText => ({ label: String(r.slug ?? 'entry'), review: MEMORY_INDEX });

/** What the action row says for each tool: what changed, and where the trader can see or undo it. */
const ACTION_TEXT: Readonly<Record<string, (result: JsonObject) => ActionText>> = {
    emit_signal: r => ({
        label: `${r.coin ?? 'signal'} ${String(r.direction ?? '').toLowerCase()} · ${r.rr ?? '?'}R`,
        review: 'Journal → Signals (recorded — settles against the tape)',
        verb: 'emitted',
    }),
    forge_tool: r => ({ label: String(r.id ?? r.name ?? 'tool'), review: 'Skills → Forged tools', verb: 'proposed' }),
    amend_memory: r => ({
        label: `notebook/${r.file ?? r.id ?? 'amendment'}`,
        review: 'Settings → Memory (log · Undo available)',
        verb: 'amended',
    }),
    skill_write: r => ({
        label: String(r.slug ?? 'skill'),
        review: r.created ? 'Skills (created)' : 'Skills (updated)',
        verb: r.created ? 'created' : 'updated',
    }),
    propose_strategy: r => ({
        label: String(r.strategy ?? 'strategy'),
        review: 'Skills → Trade plans (draft — nothing acts on it until you activate it)',
    }),
    write_memory_note: r => ({
        label: `${String(r.where ?? r.file ?? 'note')}${r.tag === 'observed' ? ' · observed' : ''}`,
        review: r.tag === 'observed' ? 'Settings → Memory (context only — never a rule)' : 'Settings → Memory',
    }),
    remember: remembered,
    memory_add: remembered,
    memory: r => ({
        label: r.target === 'user' ? 'USER.md' : 'MEMORY.md',
        review: `curated memory (${r.applied ?? 0} op · undo available)`,
        verb: 'saved',
    }),
    skill_manage: r => ({
        label: String(r.slug ?? 'skill'),
        review: `skill ${r.action ?? 'manage'} · status ${r.status ?? 'probation'} (undo available)`,
        verb: SKILL_VERBS.get(r.action) ?? 'updated',
    }),
    memory_update: r => ({
        label: String(r.slug ?? 'entry'),
        review: 'your memory index (previous value in the audit trail)',
    }),
    forget: forgotten,
    memory_delete: forgotten,
};

/** Whether the tool changes or proposes something, so that its result is kept as an action in the chat. */
export const isActionableToolResult = (r: DeskToolResult): boolean =>
    ACTIONABLE_TOOLS.has(r.name) || r.name.startsWith('custom_');

/** The action row for a tool that changed or proposed something, or null for a tool that only reads. */
export const toolActionFromResult = (name: string, ok: boolean, content: string, speaker: string): ToolAction | null => {
    if (!ACTIONABLE_TOOLS.has(name) && !name.startsWith('custom_')) return null;
    const base = { at: new Date().toISOString(), speaker, tool: name, ok, verb: ACTIONABLE_TOOL_META[name]?.verb ?? 'created' };
    if (!ok) return { ...base, label: 'rejected', review: '' };
    try {
        const result = JSON.parse(content) as JsonObject;
        const text = Object.hasOwn(ACTION_TEXT, name)
            ? ACTION_TEXT[name](result)
            : { label: String(result.name ?? result.id ?? name) };
        return { ...base, label: name, review: '', ...text };
    } catch {
        // A receipt that isn't JSON.
        return { ...base, label: name, review: '' };
    }
};

/** Words for the reasons that the market services give. */
const UNAVAILABLE_WORD: Record<string, string> = {
    collecting: 'August has only just started listening',
    fetch_failed: 'the feed did not answer',
};

/**
 * Why the data in a result is missing, or null when it is there. Don't go by `ok`: a market service that got no answer
 * returns `ok: true` with `available: false`, and its zeros would read as a quiet market.
 */
export const unavailableDigest = (content: string): string | null => {
    if (isDataUnavailable(content)) return 'not read';
    if (!content.trim().startsWith('{')) return null;
    try {
        const parsed = JSON.parse(content) as JsonObject;
        if (parsed?.available !== false) return null;
        const reason = typeof parsed.unavailableReason === 'string' ? parsed.unavailableReason : '';
        return UNAVAILABLE_WORD[reason] ?? 'not read';
    } catch {
        return null;
    }
};

const lengthOf = (list: unknown): number => Array.isArray(list) ? list.length : 0;

const orderBookDigest = (r: JsonObject): string => {
    const usdOf = (wall: unknown): number => Number((wall as { usdValue?: unknown })?.usdValue) || 0;
    const largest = (walls: unknown): string => {
        if (!Array.isArray(walls) || walls.length === 0) return '—';
        const wall = [...walls].sort((a, b) => usdOf(b) - usdOf(a))[0] as { price?: unknown; usdValue?: unknown } | null;
        return wall ? `$${Math.round(Number(wall.usdValue) / 1000)}k @ ${Number(wall.price).toLocaleString()}` : '—';
    };
    return `buy wall ${largest(r.buyWalls)} · sell wall ${largest(r.sellWalls)}`;
};

const liquidationsDigest = (r: JsonObject): string => {
    const events = Array.isArray(r.recentEvents) ? r.recentEvents : [];
    const totalUsd = events.reduce((sum, e) => sum + (Number((e as { usdValue?: unknown })?.usdValue) || 0), 0);
    return `${events.length} recent events · $${Math.round(totalUsd / 1000)}k`;
};

const derivativesDigest = (r: JsonObject): string => {
    const funding = r.fundingRate ?? r.funding;
    // Not `openInterest`, which counts coins and not dollars.
    const openInterestUsd = Number(r.openInterestValue ?? r.openInterestUsd);
    return [
        funding != null && Number.isFinite(Number(funding)) ? `funding ${(Number(funding) * 100).toFixed(4)}%` : '',
        Number.isFinite(openInterestUsd) && openInterestUsd > 0 ? `OI $${Math.round(openInterestUsd / 1e6)}M` : '',
    ].filter(Boolean).join(' · ') || 'ok';
};

/** Fields of an indicator result that are not studies. */
const NOT_A_STUDY = new Set(['symbol', 'interval', 'bars', 'error', 'checkedAt', 'data_quality', 'available', 'unavailableReason']);

const indicatorsDigest = (r: JsonObject): string => {
    const studies = Object.keys(r).filter(k => !NOT_A_STUDY.has(k)).map(k => k.replace(/_/g, ' '));
    const head = [asString(r.symbol), asString(r.interval)].filter(Boolean).join(' ');
    if (studies.length === 0) return typeof r.error === 'string' ? r.error : (head || 'ok');
    const rsi = (r.core as { rsi?: { rsi14?: number } } | undefined)?.rsi?.rsi14;
    return `${head ? `${head} · ` : ''}${studies.join(', ')}${typeof rsi === 'number' ? ` · RSI ${Math.round(rsi)}` : ''}`;
};

const setupHistoryDigest = (r: JsonObject): string => {
    if (typeof r.sample !== 'number' || r.sample <= 0) return 'no logged trades';
    // `winRate` is already in percent.
    return `${r.wins}W/${r.losses}L${typeof r.winRate === 'number' ? ` (${Math.round(r.winRate)}% win)` : ''}`;
};

const tradeLogDigest = (r: JsonObject): string => {
    const returned = typeof r.returned === 'number' ? r.returned : 0;
    if (returned === 0) return 'no journal rows matched';
    const scope = [r.coin, r.outcome].find(value => typeof value === 'string') ?? 'journal';
    return `${returned} logged ${returned === 1 ? 'trade' : 'trades'} · ${scope}`;
};

const keyLevelsDigest = (r: JsonObject): string => {
    if (typeof r.error === 'string') return r.error;
    const vwap = r.vwap && typeof r.vwap === 'object' ? ' · VWAP' : '';
    return `${lengthOf(r.resistance)} resistance · ${lengthOf(r.support)} support${vwap}`;
};

const memoryDigest = (r: JsonObject): string => {
    const slug = typeof r.slug === 'string' ? r.slug : '';
    return slug ? `${slug}${r.created === false ? ' · updated in place' : ''}` : 'ok';
};

const loadToolsDigest = (r: JsonObject): string => {
    const loaded = lengthOf(r.loaded);
    const unknown = lengthOf(r.unknown);
    return unknown > 0 ? `${loaded} loaded · ${unknown} unknown` : `${loaded} tool${loaded === 1 ? '' : 's'} loaded`;
};

const JSON_DIGESTS: Readonly<Record<string, (result: JsonObject) => string>> = {
    get_order_book: orderBookDigest,
    get_liquidations: liquidationsDigest,
    get_derivatives: derivativesDigest,
    get_price_snapshot: r => {
        const price = r.lastPrice ?? r.price ?? r.close;
        return price != null ? `price ${Number(price).toLocaleString()}` : 'ok';
    },
    get_indicators: indicatorsDigest,
    get_setup_history_stats: setupHistoryDigest,
    get_trade_log: tradeLogDigest,
    get_key_levels: keyLevelsDigest,
    remember: memoryDigest,
    memory_add: memoryDigest,
    memory_update: r => typeof r.mode === 'string' ? `${typeof r.slug === 'string' ? r.slug : ''} · ${r.mode}` : memoryDigest(r),
    memory_delete: memoryDigest,
    forget: memoryDigest,
    load_tools: loadToolsDigest,
};

/** Tools that answer in plain text. */
const TEXT_DIGESTS: Readonly<Record<string, (content: string) => string>> = {
    recall_chat: content => content.startsWith('No matching')
        ? 'no past sessions matched'
        : `${Math.min(content.split('\n').length, 5)} past passages found`,
    send_message: content => {
        const to = content.match(/^Delivered to (.+?)\./)?.[1];
        return to ? `→ ${to}` : 'message not delivered';
    },
    read_message: content => {
        if (content.startsWith('Inbox empty')) return 'inbox empty';
        const count = content.split('From ').length - 1;
        return `${count} direct message${count === 1 ? '' : 's'} read`;
    },
};

const rawToolDigest = (name: string, content: string): string => {
    if (Object.hasOwn(TEXT_DIGESTS, name)) return TEXT_DIGESTS[name](content);
    if (!Object.hasOwn(JSON_DIGESTS, name)) return 'ok';
    try {
        return JSON_DIGESTS[name](JSON.parse(content) as JsonObject);
    } catch {
        // An error message instead of JSON.
        return 'ok';
    }
};

/**
 * One line about a result, for the tool's row in the chat. It starts with the tool's name, and names the coin when that
 * isn't the one on the chart. It also says when the model saw only a part.
 */
export const digestToolResult = (name: string, ok: boolean, content: string, foreignSymbol?: string | null): string => {
    const head = `${toolLabel(name)}${foreignSymbol ? ` · ${foreignSymbol}` : ''}`;
    if (!ok) return `${head} · failed`;
    const unavailable = unavailableDigest(content);
    if (unavailable) return `${head} · unavailable — ${unavailable}`;
    const clipped = findClipIn(content);
    return `${head} · ${rawToolDigest(name, content)}${clipped ? ` · clipped ${clipped.kept}/${clipped.total}` : ''}`;
};
