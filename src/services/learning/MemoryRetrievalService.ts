/**
 * Picks what a prompt gets from the notebook for this trade: the trader's rules, the skills and facts that fit, what went
 * wrong before, and the last few diary entries of the coin.
 *
 * Everything shares one size limit and the best matches win. A model that wants more calls the `recall` tool.
 */

import { LoggedTrade } from '../../types';
import { clipNote } from '../../utils/harnessMarks';
import { dedupeInjectionBlocks } from '../../utils/memoryInjectionDedup';
import {
    RECENT_TRADES_WINDOW,
    briefFingerprint,
    buildRecentTradesBrief,
    neutralRowsText,
    selectRecentTrades,
    tallyLine,
} from '../../utils/recentTradesBrief';
import { isHiddenNote } from './hiddenNote';
import { searchNotebookNotes } from './notebook/modelNotes';
import { getMemoryFiles } from './notebook/notebookState';
import { readDiaryEntries, DIARY_DIGEST_MAX_ENTRIES } from './notebook/tradeDiary';
import { readMarketSchema, MARKET_SCHEMA_MAX_CHARS } from './MarketSchemaService';
import { findRelevantTrades } from './PatternMemorySynthesisService';
import { contentWords, jaccard } from '../../utils/textOverlap';
import { isSkillFile, listSkillFiles, type SkillFile } from './skills/skillFiles';
import { skillFormatIssues } from '../../utils/skillFrontmatter';
import { type MemoryRetrievalQuery } from './MemoryGraph';
import { charsForTokens, windowBudgetTokens } from '../../utils/tokenEstimate';
import { getActiveUsername } from '../../utils/activeUser';

export type { MemoryRetrievalQuery };

/** Floor for the notebook slice — the smallest allowance the retrieval may use,
 *  however small the model's window.
 *
 * It used to be the WHOLE allowance, which meant a 900-character notebook slice
 * was the model's entire retrieved memory whether it was talking to an 8K model
 * or a 1M one. The effective budget now scales with the context window (see
 * `notebookSliceChars`) and this constant only stops it shrinking.
 *
 * There is no per-stage budget any more. The rebuttal slice was assembled on
 * every send and read by nobody, and the verdict stage was never called: the
 * seats that answer the trader all read at the same depth, so one budget
 * covers it.
 */
const NOTEBOOK_SLICE_FLOOR_CHARS = 900;

/** Fraction of the model's context window spent on retrieved memory, and a
 *  hard ceiling so a 1M-context model is not sent an unbounded notebook. */
const MEMORY_CONTEXT_FRACTION = 0.02;
const MEMORY_CONTEXT_MAX_TOKENS = 900;

/** Effective character budget for the notebook slice: window-derived, never
 *  below the floor, never above the ceiling. */
export const notebookSliceChars = (contextWindowTokens?: number): number => {
    const tokens = windowBudgetTokens(
        MEMORY_CONTEXT_FRACTION,
        MEMORY_CONTEXT_MAX_TOKENS,
        contextWindowTokens,
    );
    return Math.max(NOTEBOOK_SLICE_FLOOR_CHARS, charsForTokens(tokens));
};

/** Minimum content-word overlap between a skill's own words and the live
 *  setup for the skill to be retrieved at all. */
const DESCRIPTION_MATCH_MIN = 0.2;
const RISK_RULES_MAX = 300;
const MISTAKE_LINE_MAX = 200;
/** The diary digest's hard character ceiling — the recency window (last
 *  `DIARY_DIGEST_MAX_ENTRIES` entries) is ALSO capped in chars, so a
 *  lesson-heavy diary cannot spend the whole slice on the past. Sized to
 *  show the window whole: four compact entries run ~500 chars. The block is
 *  injected AFTER the mistake line, so a slice that fills above it elides
 *  the diary first. */
const DIARY_DIGEST_MAX_CHARS = 600;
/** Extra matched skills the `recall` tool lists as index lines, on top of the
 *  one it returns in full: one matching skill is a coincidence, three a
 *  pattern the seat can then open deliberately. */
const RECALL_EXTRA_SKILLS = 2;

export interface RetrievedMemorySource {
    path: string;
    kind: 'identity' | 'skill' | 'playbook' | 'diary' | 'rules' | 'similar' | 'schema';
}

interface SkillMatch {
    skill: SkillFile;
    score: number;
}

/** The words a live setup contributes to a skill match. */
const skillSetupText = (query: MemoryRetrievalQuery): string => [
    query.coin, query.direction, query.family, query.pattern, query.regime,
].filter(Boolean).join(' ');

/** The pushy description template ends with a "Do NOT use for X" exclusion.
 *  The scorer cannot weigh negation, so the clause is cut before scoring — a
 *  description that names the situation it refuses must not have that
 *  situation's words counted toward a match. */
const positiveDescription = (description: string): string => {
    const at = description.search(/\bdo\s+not\s+use\b/i);
    return at >= 0 ? description.slice(0, at) : description;
};

/** How much a skill's own words overlap the live setup. The description comes
 *  first because it is the activation key; the procedure second, so a reworded
 *  description still finds the skill that does the same work. */
const skillSetupScore = (skill: SkillFile, query: MemoryRetrievalQuery): number => {
    const setup = contentWords(skillSetupText(query));
    if (setup.size === 0) return 0;
    const desc = contentWords(positiveDescription(skill.description));
    const body = contentWords(skill.body);
    return jaccard(desc, setup) * 0.7 + jaccard(body, setup) * 0.3;
};

/** Enabled skills whose own words describe this setup, best first. There is
 *  no approval, status or evidence gate: a file in the library is a skill.
 *  The ONE format gate is `skillFormatIssues` — recall must not hand the model
 *  a body the catalogue deliberately did not show it. The reasons reach the
 *  writer through `skill_index`, so a dropped skill can still be repaired. */
export const rankedMatchedSkills = (
    query?: MemoryRetrievalQuery,
    asOfMs?: number,
): SkillMatch[] => {
    if (!query) return [];
    return listSkillFiles()
        .filter(s => s.file.enabled && (asOfMs === undefined || s.file.createdAt <= asOfMs))
        .filter(s => skillFormatIssues(s.file.content).length === 0)
        .map(skill => ({ skill, score: skillSetupScore(skill, query) }))
        .filter(m => m.score >= DESCRIPTION_MATCH_MIN)
        .sort((a, b) => b.score - a.score);
};

const bestMatchedSkill = (
    query?: MemoryRetrievalQuery,
    asOfMs?: number,
): SkillMatch | null => rankedMatchedSkills(query, asOfMs)[0] ?? null;

/** One-line index entry: the slug and the description. No status, no record —
 *  a skill is a document, listed the way Claude lists one. */
export const skillIndexLine = (skill: SkillFile): string =>
    `${skill.slug}: ${skill.description || skill.name}`;

/** When the file was last edited. A skill carries no evidence, so this is the
 *  only freshness a reader can honestly be given. */
const lastEditedNote = (skill: SkillFile): string => {
    const days = Math.floor((Date.now() - skill.file.updatedAt) / 86_400_000);
    if (days <= 0) return 'edited today';
    if (days === 1) return 'edited yesterday';
    if (days <= 30) return `edited ${days}d ago`;
    if (days <= 90) return `edited ${Math.floor(days / 7)}w ago`;
    return 'edited 3+ months ago — verify before relying on it';
};

/**
 * #5 dynamic context injection: skill bodies may reference ${SYMBOL} /
 * ${REGIME} / ${DIRECTION}; substituted with the live setup at assembly
 * time so the model reads facts, not placeholders.
 */
function substituteSkillContext(text: string, query?: MemoryRetrievalQuery): string {
    return text
        .replace(/\$\{SYMBOL\}/g, (query?.coin ?? 'this coin').toUpperCase())
        .replace(/\$\{REGIME\}/g, (typeof query?.regime === 'string' && query.regime) || 'the current regime')
        .replace(/\$\{DIRECTION\}/g, (query?.direction === 'Long' || query?.direction === 'Short') ? query.direction : 'either direction');
}

/** Matched-skill block. A seat gets the INDEX LINE and opens the document with
 *  `skill_view` / `recall` when it wants the body — pull, never push. */
const matchedSkillBlock = (
    query?: MemoryRetrievalQuery,
    asOfMs?: number,
): { text: string; skill: SkillFile | null; name: string } => {
    const match = bestMatchedSkill(query, asOfMs);
    if (!match) return { text: '', skill: null, name: '' };
    const { skill } = match;
    // The age rides the PUSHED line, not only the recall tool's readout — a
    // months-old skill otherwise re-fires into every matching turn with no
    // freshness cue at all.
    return { text: `[skills/${skill.slug}] ${skillIndexLine(skill)} (${lastEditedNote(skill)})`, skill, name: skill.slug };
};

/**
 * Risk-rules excerpt — hard rules only (always-on identity file), capped tight.
 */
const riskRulesBlock = (): string => {
    const { files, folders } = getMemoryFiles();
    const folder = folders.find(f => f.name === 'rules');
    const file = files.find(f => f.folderId === folder?.id && f.name === 'risk-rules.md');
    if (!file?.enabled) return '';
    // Strip the instructional preamble — keep bullet lines only.
    const bullets = file.content.split('\n').filter(l => l.trim().startsWith('-')).slice(0, 6).join('\n');
    if (!bullets) return '';
    return cap(`[rules/risk-rules.md]\n${bullets}`, RISK_RULES_MAX);
};

/**
 * Identity slice — profile/memory.md ("About the Trader"), compact and
 * always-on. Who the model is: stats, preferences, style. Capped tight.
 */
const identityBlock = (): string => {
    const { files, folders } = getMemoryFiles();
    const folder = folders.find(f => f.name === 'profile');
    const file = files.find(f => f.folderId === folder?.id && f.name === 'memory.md');
    if (!file?.enabled) return '';
    const bullets = file.content.split('\n').filter(l => l.trim().startsWith('-')).slice(0, 7).join('\n');
    if (!bullets) return '';
    return cap(`[profile/memory.md]\n${bullets}`, 300);
};

/** The recurring-mistakes line for this coin. Skills no longer carry the
 *  structured coin/kind fields that used to silence it, so the trader's own
 *  recorded warning is always shown — an absent line would be a claim no
 *  reader could verify. */
const uncoveredMistakeLine = (query?: MemoryRetrievalQuery): string => {
    if (!query?.coin) return '';
    const { files, folders } = getMemoryFiles();
    const rulesFolder = folders.find(f => f.name === 'rules');
    const file = files.find(f => f.folderId === rulesFolder?.id && f.name === 'recurring-mistakes.md');
    if (!file?.enabled) return '';
    const line = file.content
        .split('\n')
        .find(l => l.includes(` ${query.coin!.toUpperCase()} `) || l.includes(`${query.coin!.toUpperCase()} `));
    if (!line) return '';
    return cap(`[rules/recurring-mistakes.md]
${line.trim()}`, MISTAKE_LINE_MAX);
};

/**
 * The MARKET_SCHEMA index for this coin (Meta-RAM): units, funding clock,
 * session overlaps, regime conventions and the learned traps — the crisp
 * market facts a seat needs BEFORE it argues structure. Injected after the
 * mistake line and before the diary: the index leads, the ground truth
 * follows. Empty when the query names no coin or the coin has no schema yet.
 */
export const marketSchemaBlock = (query?: MemoryRetrievalQuery): string => {
    if (!query?.coin) return '';
    const content = (() => {
        try {
            return readMarketSchema(query.coin!);
        } catch {
            return '';
        }
    })();
    if (!content.trim()) return '';
    return cap(`[market-schema/${query.coin.toUpperCase()}]\n${content.trim()}`, MARKET_SCHEMA_MAX_CHARS);
};

/**
 * The per-coin diary digest (O-149): the settlement diary's most recent
 * entries for THIS coin, oldest first, under the recency + char window.
 * This is the OFFLOAD half finally reaching the LOAD half — an entry written
 * on resolution is retrievable by the next analysis turn on the same symbol.
 * Empty when the query names no coin or the coin has no diary yet.
 */
export const diaryDigestBlock = (query?: MemoryRetrievalQuery): string => {
    if (!query?.coin) return '';
    const entries = (() => {
        try {
            return readDiaryEntries(query.coin!, DIARY_DIGEST_MAX_ENTRIES);
        } catch {
            return [];
        }
    })();
    if (entries.length === 0) return '';
    const body = entries.join('\n');
    const clipped = body.length > DIARY_DIGEST_MAX_CHARS
        ? `${body.slice(0, DIARY_DIGEST_MAX_CHARS).trimEnd()}…`
        : body;
    return `[trader-diary/${query.coin.toUpperCase()}]\n${clipped}`;
};

/** Similar closed trades — verdict-stage history (and the recall tool). */
const similarTradesBlock = (query: MemoryRetrievalQuery | undefined, trades?: LoggedTrade[], asOfMs?: number): string => {
    if (!trades || trades.length === 0 || !query) return '';
    // Age-decayed similarity — old associations weigh less in
    // prompts, honoring the edge-decay contract end to end.
    const relevant = findRelevantTrades({
        coin: query.coin,
        direction: query.direction === 'Long' || query.direction === 'Short' ? query.direction : undefined,
        pattern: query.pattern,
        family: query.family,
        regime: query.regime as 'trending' | 'ranging' | 'volatile' | 'compression' | undefined,
    }, trades, { decayByAge: true, cutoffMs: asOfMs }).slice(0, 5);
    if (relevant.length === 0) return '';
    const lines = relevant.map(t =>
        `- ${t.coin} ${t.direction} ${t.outcome} (${t.similarity}% similar)${t.keyLesson ? ` — ${t.keyLesson}` : ''}`
    );
    return `**Similar closed trades**\n${lines.join('\n')}`;
};

const cap = (text: string, n: number): string =>
    text.length <= n ? text : `${text.slice(0, n).trimEnd()}\n…`;

/**
 * Recent form — what the last 20 logged trades did, in the shape the reader may
 * use it in.
 *
 * Two renderings, one builder:
 *  - analyst seats get the TAPE: neutral rows, no win rate, no streak. A seat
 *    arguing this setup must be able to check "my last losses were all revenge
 *    trades" against the record, but handing every opening prompt "you are three
 *    losses deep" is priming dressed as evidence — which is why loss-priming
 *    lives in its own deliberate, coin-scoped slice.
 *  - the moderator (and the post-mortem, which reuses its path) gets the TALLY:
 *    streak, win rate, net PnL. Weighing recent form is its actual job.
 *
 * Rows are day-level and ~50 chars each, so the window costs roughly what a
 * matched skill costs rather than what a market packet does; the full ISO row
 * stays behind `get_trade_log`. Both renderings are fingerprinted into the
 * injection record, which a trade reaches through its own `sourceRunId`.
 */
const recentFormBlock = (
    trades?: LoggedTrade[],
    asOfMs?: number,
    audience: 'analyst' | 'moderator' = 'analyst',
): string => {
    if (!trades || trades.length === 0) return '';
    const visible = asOfMs === undefined
        ? trades
        : trades.filter(t => {
            const ms = Date.parse(t.timestamp ?? '');
            return Number.isFinite(ms) && ms <= asOfMs;
        });
    const brief = buildRecentTradesBrief(selectRecentTrades(visible, { limit: RECENT_TRADES_WINDOW }));
    if (brief.rows.length === 0) return '';
    // Two shapes on purpose. An analyst arguing THIS setup gets the tape — rows,
    // no aggregate framing — because a streak handed to every opening prompt is
    // priming, not evidence. The moderator, whose job is to weigh recent form
    // against the debate, gets the tally.
    return audience === 'moderator'
        ? `**Recent form**\n${tallyLine(brief, 'Last 20 logged trades')}`
        : `**Your logged trades**\n${neutralRowsText(brief)}`;
};

/** Cross-block dedup: the seam's sentence-level rule lives in ONE module
 *  (O-39) so the seat prompt's skills+rules join in `chatSurfaceTurn` and this
 *  slice drop the same reworded rule the same way. The old line-equality
 *  version missed a reworded rule ("never risk more than 1%" vs "risk no more
 *  than 1%") — a content-word jaccard over sentences is the match now. */
const dedupeContentLines = (sections: string[]): string[] =>
    dedupeInjectionBlocks(sections).blocks;

export function listRetrievedMemorySources(
    query?: MemoryRetrievalQuery,
    trades?: LoggedTrade[],
    audience: 'analyst' | 'moderator' = 'analyst',
): RetrievedMemorySource[] {
    const out: RetrievedMemorySource[] = [];
    if (identityBlock()) out.push({ path: 'profile/memory', kind: 'identity' });
    const skillMatch = matchedSkillBlock(query);
    if (skillMatch.skill) out.push({ path: `skills/${skillMatch.name}`, kind: 'skill' });
    if (riskRulesBlock()) out.push({ path: 'rules/risk-rules', kind: 'rules' });
    if (uncoveredMistakeLine(query)) out.push({ path: 'rules/recurring-mistakes', kind: 'rules' });
    if (marketSchemaBlock(query)) out.push({ path: `market-schema/${(query?.coin ?? '').toUpperCase()}`, kind: 'schema' });
    if (diaryDigestBlock(query)) out.push({ path: `trader-diary/${(query?.coin ?? '').toUpperCase()}`, kind: 'diary' });
    if (similarTradesBlock(query, trades)) out.push({ path: 'journal/similar-trades', kind: 'similar' });
    if (recentFormBlock(trades, undefined, audience)) out.push({ path: 'journal/recent-form', kind: 'similar' });
    return out;
};

/**
 * Capped, setup-ranked harness context.
 *
 * Fill order per stage (budget enforced across all non-doctrine blocks):
 *   1. best matched skill   2. risk-rules excerpt   3. uncovered mistake line
 *   4. similar trades (verdict only)
 * Doctrine has its own always-on slot and does not count against the budget.
 */
export interface MemoryContextOptions {
    /** Record the injection in the attribution ledger — OPT IN.
     *
     *  A record says "the model saw this block in this run". So a record may
     *  only be written for a block that was ACTUALLY SENT. This used to default
     *  to ON, and the pipeline assembles a full retrieval (matched skill body,
     *  risk rules, similar setups, the skill-trigger note) into a prompt it then
     *  never sends — so the ledger credited skills for context the model never
     *  read.
     *
     *  Callers that really send the block opt in explicitly:
     *  `services/agents/botLearning.ts` (a bot's shared-memory context, which
     *  rides its prompt). */
    recordInjections?: boolean;
    /** Per-run id stamped on the injection record, so the rows of one send can
     *  be read back together. */
    runId?: string;
    /** Point-in-time replay cutoff (epoch ms). When set, skills created after
     *  it are invisible, and the last-edited note is aged from it.
     *  Omitted ⇒ today's behavior, byte-identical. */
    asOfMs?: number;
    /** The model's context window (tokens) — threads to `notebookSliceChars`
     *  so the budget derives from the REAL window instead of always
     *  assuming the default. Omitted ⇒ `DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS`,
     *  byte-identical to before the field existed. */
    contextWindowTokens?: number;
}

export function getMemoryFilesContext(
    query?: MemoryRetrievalQuery,
    trades?: LoggedTrade[],
    audience: 'analyst' | 'moderator' = 'analyst',
    options?: MemoryContextOptions,
): string {
    const budget = notebookSliceChars(options?.contextWindowTokens);
    const blocks: string[] = [];
    /** What ACTUALLY made it into the prompt — recorded for attribution. */
    const injected: Array<{ path: string; kind: string; chars?: number; fingerprint?: string }> = [];
    let used = 0;
    /** Characters that existed but did not fit. Reported to the model rather
     *  than cut silently: a silent trim makes an absent lesson look like a
     *  contradicted one, and the model cannot ask for what it cannot see. */
    let elidedChars = 0;

    const push = (block: string): number => {
        if (!block || used >= budget) {
            if (block && used >= budget) elidedChars += block.length;
            return 0;
        }
        const room = budget - used;
        const capped = cap(block, room);
        blocks.push(capped);
        used += capped.length;
        if (capped.length < block.length) elidedChars += block.length - capped.length;
        return capped.length;
    };

    const identChars = push(identityBlock());
    if (identChars > 0) injected.push({ path: 'profile/memory', kind: 'identity', chars: identChars });
    const primary = matchedSkillBlock(query, options?.asOfMs);
    {
        const skillChars = push(primary.text);
        if (skillChars > 0 && primary.skill) {
            injected.push({ path: `skills/${primary.name}`, kind: 'skill', chars: skillChars });
        }
    }
    const riskChars = push(riskRulesBlock());
    if (riskChars > 0) injected.push({ path: 'rules/risk-rules', kind: 'rules', chars: riskChars });
    const mistakeChars = push(uncoveredMistakeLine(query));
    if (mistakeChars > 0) injected.push({ path: 'rules/recurring-mistakes', kind: 'rules', chars: mistakeChars });
    // Meta-RAM: the coin's MARKET_SCHEMA index — units, funding, sessions,
    // regime conventions, learned traps — ahead of the diary's ground truth.
    const schemaChars = push(marketSchemaBlock(query));
    if (schemaChars > 0) injected.push({ path: `market-schema/${(query?.coin ?? '').toUpperCase()}`, kind: 'schema', chars: schemaChars });
    // O-149: the settlement diary's recency window for THIS coin — the
    // OFFLOAD write becomes LOAD-readable on the next analysis turn.
    const diaryChars = push(diaryDigestBlock(query));
    if (diaryChars > 0) injected.push({ path: `trader-diary/${(query?.coin ?? '').toUpperCase()}`, kind: 'diary', chars: diaryChars });
    // Every stage, both audiences: a seat arguing this setup should know the
    // trader is 3 losses deep before it argues, not after.
    const formBlock = recentFormBlock(trades, options?.asOfMs, audience);
    const formChars = push(formBlock);
    if (formChars > 0) {
        // The fingerprint says WHICH brief this run saw, per audience. A trade
        // row carries its `sourceRunId`, so a decision can be traced back to the
        // exact context it was made in instead of the code that made it.
        injected.push({
            path: 'journal/recent-form',
            kind: 'similar',
            chars: formChars,
            fingerprint: briefFingerprint(formBlock),
        });
    }
    if (blocks.length === 0) return '';

    // Telemetry (fire-and-forget): record which blocks ACTUALLY reached the
    // prompt, so the provenance strip can name them instead of guessing from
    // what matched.
    //
    // OPT IN, not opt out. A record claims what a run was shown, so it may
    // only be written for a block that was ACTUALLY SENT — and the pipeline
    // assembles this whole retrieval into a prompt it never sends.
    // The default is therefore FALSE, and a send site says `recordInjections:
    // true` (the bot's shared-memory context does) while a synthetic context
    // says nothing at all.
    if (injected.length > 0 && options?.recordInjections === true) {
        void (async () => {
            try {
                const { recordMemoryInjection } = await import('./MemoryInjectionService');
                await recordMemoryInjection(getActiveUsername(), {
                    stage: 'opening',
                    audience,
                    coin: query?.coin,
                    sources: injected,
                    runId: options?.runId,
                });
            } catch { /* telemetry must never break prompt assembly */ }
        })();
    }

    const parts: string[] = [];
    if (blocks.length > 0) parts.push(blocks.join('\n\n'));
    if (elidedChars > 0) {
        // Through `clipNote` rather than hand-written: it names how much was
        // KEPT as well as dropped, which is what lets `findClipIn` read this
        // back and the fence legend describe it. The old phrasing reported only
        // the loss, so the activity line could not say "clipped n/m".
        parts.push(clipNote({
            source: 'notebook memory',
            kept: used,
            total: used + elidedChars,
            guidance: 'treat the absence above as "not injected", NOT as '
                + '"no lesson exists" — the recall tool can retrieve more',
        }));
    }

    return `═══════════════════════════════════════════════════════════════
📓 MY MEMORY (what matches THIS setup — not a blank slate)
═══════════════════════════════════════════════════════════════
Do not contradict a confirmed rule without strong new evidence. Need more
history? Call the recall tool with this setup's coin/topic.
═══════════════════════════════════════════════════════════════
${dedupeContentLines(parts).join('\n\n---\n\n')}`;
};

// ─── recall tool (pull-over-push) ───────────────────────────────────────────

interface RecallRequest {
    /** Free-text topic: usually the coin ("BTC"), optionally + direction/pattern. */
    topic: string;
}

/**
 * Handle a model-initiated `recall` desk-tool call: search the notebook the
 * way the retrieval layer does and hand back a compact digest — matched
 * skills (top 3, one-line each), matching NOTE files (the write_memory_note
 * surface), similar closed trades, uncovered mistakes, and the current
 * doctrine header. Budget-capped like every other slice.
 */
export function handleRecallTool(
    args: RecallRequest,
    trades?: LoggedTrade[],
): string {
    const raw = (args.topic || '').trim();
    if (!raw) return JSON.stringify({ error: 'recall requires a topic, e.g. {"topic": "BTC long"}' });

    // Parse "BTC long" / "ETH short sweep" style topics into a query.
    const words = raw.toLowerCase().split(/\s+/);
    const direction = words.includes('long') ? 'Long' : words.includes('short') ? 'Short' : undefined;
    const coin = words.find(w => w !== 'long' && w !== 'short' && w.length >= 2)?.toUpperCase();
    const query: MemoryRetrievalQuery = {
        coin,
        direction: direction as MemoryRetrievalQuery['direction'],
        family: undefined,
        pattern: undefined,
    };

    const sections: string[] = [];

    // A NOTE NAMED EXACTLY IS SERVED WHOLE. The topics index promises the note and the only
    // reader returned one 240-character line (the 2026-10-27 audit §4). A name in the index is an
    // address; this is what makes it one. A private or deleted note is not in the index, so it has
    // no address here. Bounded, and a cut says how much is missing.
    try {
        const key = raw.toLowerCase().replace(/\.md$/, '').replace(/[\s_-]+/g, ' ').trim();
        const note = getMemoryFiles().files.find(f => {
            if (f.enabled === false || isSkillFile(f)) return false;
            if (!f.content.trim() || isHiddenNote(f.content)) return false;
            const name = f.name.toLowerCase().replace(/\.md$/, '').replace(/[\s_-]+/g, ' ').trim();
            return !!key && (name === key || (key.length >= 4 && (name.includes(key) || key.includes(name))));
        });
        if (note) {
            const body = note.content.trim();
            const budget = 4_000;
            const shown = body.length > budget
                ? `${body.slice(0, budget)}
${clipNote({
                    source: `notebook note "${note.name}"`,
                    kept: budget,
                    total: body.length,
                    guidance: 'ask for a narrower part of this note rather than assuming the rest',
                })}`
                : body;
            sections.push(`NOTE ${note.name}:
${shown}`);
        }
    } catch { /* a note lookup must never cost the recall */ }

    // Pull tier: #1 gets the full body; runners-up appear as one-line index
    // entries so the model knows they exist and can ask again specifically.
    const matches = rankedMatchedSkills(query).slice(0, 1 + RECALL_EXTRA_SKILLS);
    matches.forEach((m, i) => {
        if (i === 0) {
            sections.push(`SKILL ${m.skill.slug} (${lastEditedNote(m.skill)}):
${substituteSkillContext(m.skill.body, query)}`);
        } else {
            sections.push(`SKILL (also matches) ${skillIndexLine(m.skill)}`);
        }
    });

    const mistakes = uncoveredMistakeLine(query);
    if (mistakes) sections.push(mistakes.replace(/^\[[^\]]+\]\n/, ''));

    // The coin's MARKET_SCHEMA index rides recall too — a seat told the
    // schema exists can pull it whole instead of guessing the units.
    const schema = marketSchemaBlock(query);
    if (schema) sections.push(schema.replace(/^\[[^\]]+\]\n/, ''));

    // The model's own NOTES (write_memory_note → lessons/, rules/, …): these
    // files have no SKILL frontmatter, so the skill tier above never sees
    // them — without this, a saved lesson is invisible to the very tool whose
    // description promises "lessons learned" (observed 2026-09-14).
    const notes = searchNotebookNotes(raw);
    if (notes.length > 0) {
        sections.push(notes.map(n => `NOTE ${n.path}:\n${n.excerpt}`).join('\n'));
    }

    const similar = similarTradesBlock(query, trades);
    if (similar) sections.push(similar);

    if (sections.length === 0) {
        return JSON.stringify({ result: `No notebook memory found for "${raw}".` });
    }
    const digest = sections.join('\n\n');
    return JSON.stringify({
        result: digest.length > MAX_TOOL_CONTENT_RECALL ? `${digest.slice(0, MAX_TOOL_CONTENT_RECALL)}\n…` : digest,
    });
};
/** The recall digest ceiling: a named note may occupy its own 4k budget, so the
 *  result must have room for that whole body plus the ranked index rows below. */
const MAX_TOOL_CONTENT_RECALL = 6_000;
