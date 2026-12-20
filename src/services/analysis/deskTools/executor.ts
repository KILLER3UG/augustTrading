import { DeskToolCall, DeskToolContext, DeskToolResult } from './types';
import { MAX_TOOL_CONTENT_CHARS, TOOL_BUDGETS, budgetToolContent, rejectedResult, seatAllows, seatAllowsMcp, spillReceiptAllowed } from './guards';
import { DESK_BOOT_SESSION_ID, READ_PAGE_CHARS, TOOL_CACHE_TTL_MS, cacheAgeNote, cacheTool, cacheableResult, chartCacheScope, inFlightPrewarm, klineBackedCacheTtlMs, prewarmKey, toolCache, toolCacheKey } from './toolCache';
import { asString, asSymbol, liveFormingCandleOf, liveMarkForSymbolOf, packetStamps, resolvedSymbolField } from './internal';
import { DESK_TOOL_DEFINITIONS, isQuantEngineMcpTool } from './definitions';
import { PRICE_SNAPSHOT_INTERVALS, normalizePriceSnapshotInterval, runAllTimeframes, runBtcContext, runDerivatives, runIndicators, runKeyLevels, runLiquidations, runOrderBook, runPriceSnapshot, runSession, runWebSearch } from './handlers/marketHandlers';
import { runGetChartStudies, runGetChartView } from './handlers/chartHandlers';
import { runGoalTool } from './handlers/goalHandlers';
import { runJournalTool } from './handlers/journalHandlers';
import { runMemoryWriteTool } from './handlers/memoryWriteHandlers';
import { runSimulationTool } from './handlers/simulationHandlers';
import { DESK_TOOL_TIMEOUT_MS, withinToolDeadline } from './turnBudget';
/**
 * Desk tools — live lookups analysts can call before writing the trade brief.
 * Uses existing market services + a keyless web search (DuckDuckGo).
 * Confirmed ToolForge tools (model-authored HTTP recipes, services/tools/
 * toolForge) merge into the same loop via their own hardened executor.
 */

import type { Kline } from '../../../types/message';
import { getHarnessSettings } from '../../../utils/harnessSettings';
import { DEFAULT_SYMBOL } from '../../../config/exchangeEndpoints';
import { KLINE_INTERVALS_5M_TO_1D } from '../../../utils/chartIntervals';
import { isBlockedInPlanMode, MEMORY_OFF_TOOLS, STAMPED_TOOLS, STATEFUL_DESK_TOOLS, toolLabel } from '../../../utils/toolKinds';
import { skillFormatIssues } from '../../../utils/skillFrontmatter';
import { baseOf } from '../../../utils/symbol';
import { RECENT_TRADES_WINDOW, buildRecentTradesBrief, selectRecentTrades, tallyLine } from '../../../utils/recentTradesBrief';
import { dataUnavailable, isDataUnavailable } from '../../../utils/harnessMarks';
import { filterTradesBySimulationMode, countSimulatedTrades, isSimulatedTrade, type SimulationStatsMode } from '../../tracking/paperExecution';
import { paperAccountSnapshot, submitPaperOrder } from '../../paper/PaperBrokerService';
import type { PaperOrderAction, PaperSide } from '../../paper/paperCore';
import { CHART_ACTION_TOOL_DEFS } from '.././deskToolShared';
import { coerceToolArguments, formatTypedRepairRejection, recordCoercionAudit } from '.././toolArgCoercionCore';
// The moved vocabulary is re-exported for the lazy consumers and the
// contract suite: one definition, two addresses.
import { fetchMarkIndex, normalizeSymbol, verifySymbolAgainstUniverse } from '.././MarketDataService';
import { sameSymbol } from '../../trade/symbolMark';
// The market-structure tools ride in LAZY, like the hybrid packet: the cores
// and their adapter stay out of the entry graph until a seat actually calls
// one (O-146 — the entry chunk is over its ratchet; a static import here
// grows it for every boot). Types are erased, so they may import statically.
import type { ProfileAnchor } from '.././marketTools';
import { CHART_INTERVALS } from '../../../utils/chartIntervals';

/** The one lazy door to the market-structure tool adapters. */
const importMarketTools = (): Promise<typeof import('.././marketTools')> => import('.././marketTools');
import { handleRecallTool } from '../../learning/MemoryRetrievalService';
import { readToolArtifact } from '.././toolArtifactStore';
import { formatSkillUri, isSafeSkillRelativePath, parseSkillUri, SKILL_FILES_SAMPLE_CAP } from '../../learning/skillUriCore';
import type { DiagnosisBrief } from '../../tracking/diagnosisBrief';

export async function executeDeskTool(
    call: DeskToolCall,
    context: DeskToolContext = {},
): Promise<DeskToolResult> {
    const fallback = context.defaultSymbol || DEFAULT_SYMBOL;
    // PLAN MODE (read-only lock, Seam 3): hard-refuse any execution, watch-arming,
    // or mutating write tool at dispatch time regardless of how the call arrived.
    if (context.planMode === true && isBlockedInPlanMode(call.name)) {
        return {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            content: JSON.stringify({
                ok: false,
                error: 'plan_mode_locked',
                tool: call.name,
                reason: `${call.name} is locked on a /plan turn (read-only). Send the request without /plan to execute or write.`,
            }),
        };
    }
    // OUTBOUND MCP tools are named dynamically (`mcp__server__tool`) and are
    // granted by the trader's server config, not the static seat list. Plan
    // Mode and the write gate are re-checked here, at the one executor.
    if (call.name.startsWith('mcp__')) {
        if (!seatAllowsMcp(context.allowedTools)) {
            return rejectedResult(call, `${call.name} rejected: MCP tools are not available on this restricted seat.`);
        }
        // Discovery already drops the quant engine when it is off; this is the
        // backstop for a name the model typed anyway (text tool calls).
        if (isQuantEngineMcpTool(call.name) && !getHarnessSettings().quantEngineEnabled) {
            return rejectedResult(call, `${call.name} rejected: the quant engine is off in Settings → Analysis. Decide without it.`);
        }
        try {
            const { executeMcpTool, getMcpServerForTool } = await import('../../infrastructure/mcpClientService');
            const { mcpToolAllowedInContext } = await import('../../../utils/mcpClientCore');
            const server = await getMcpServerForTool(call.name);
            if (!server) return rejectedResult(call, `${call.name} rejected: no configured MCP server owns this tool.`);
            if (!mcpToolAllowedInContext(server, { planMode: context.planMode === true })) {
                return rejectedResult(call, `${call.name} rejected: ${server.name} is write-capable and Plan Mode is active.`);
            }
            const result = await executeMcpTool(call.name, (call.arguments ?? {}) as Record<string, unknown>, {
                planMode: context.planMode === true,
            });
            if (!result.ok) return rejectedResult(call, `${call.name} rejected: ${result.error ?? 'MCP call failed'}`);
            return {
                toolCallId: call.id,
                name: call.name,
                ok: true,
                content: (result.content ?? '').slice(0, MAX_TOOL_CONTENT_CHARS),
            };
        } catch (error) {
            return rejectedResult(call, `${call.name} rejected: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    // TRANSPORT-AGNATIVE ALLOW-LIST (deep-dive 2026-09-15): the offer-time
    // filter in the loop only shapes what a NATIVE-format provider sees.
    // On text-protocol transports the model can emit a tag for ANY desk
    // tool — including ones its seat policy forbids (an arbiter seat
    // writing `remember`/`write_memory_note`/`forget`). The executor is the
    // one chokepoint every transport passes through, so the list is enforced
    // HERE, before the cache and before the switch.
    if (!seatAllows(context.allowedTools, call.name)) {
        return rejectedResult(call, `${call.name} rejected: this tool is not available on this seat.`
            + ` The catalogue in your system prompt lists what THIS seat may load — call load_tools from it instead of retrying this name.`);
    }
    if (context.memoryEnabled === false && MEMORY_OFF_TOOLS.has(call.name)) {
        return rejectedResult(call, `${call.name} rejected: memory is OFF for this turn — nothing is read or saved.`);
    }
    if (call.name === 'forget' && typeof context.lastUserMessage === 'string') {
        const asked = /\b(?:forget|delete|remove|drop|erase|wipe|stop\s+(?:remembering|saving)|don['’]?t\s+remember)\b/i
            .test(context.lastUserMessage);
        if (!asked) {
            return rejectedResult(call, "forget rejected: the trader's latest message did not ask to forget anything; ask before deleting a memory.");
        }
    }
    // Repeat calls within the TTL (every seat asks the same desk) are served
    // from cache — identical market data, zero extra network round-trips.
    // Only the whitelisted network readers take part (see CACHEABLE_TOOLS).
    // Scoped by the chart the call came from: an argument-less
    // `get_market_packet` issued on the BTC dock and on the ETH dock used to
    // collide as `get_market_packet:{}` and hand one symbol's tape to the
    // other for the whole TTL — wrong data, not merely stale data.
    const cacheKey = toolCacheKey(call, chartCacheScope(context.defaultSymbol, context.chartInterval));
    const cacheable = cacheableResult(call.name);
    const existingCached = cacheable ? toolCache.get(cacheKey) : undefined;
    if (cacheable && (!existingCached || Date.now() - existingCached.at >= existingCached.ttl)) {
        const pending = context.prewarmScope
            ? inFlightPrewarm.get(prewarmKey(context.prewarmScope, cacheKey))
            : undefined;
        if (pending) {
            try { await pending; } catch { /* fall through to live execution */ }
        }
    }
    const cached = cacheable ? toolCache.get(cacheKey) : undefined;
    if (cached && Date.now() - cached.at < cached.ttl) {
        // The cached packet body is PRE-STAMP: re-stamp with THIS call's
        // live mark / forming candle so a cache hit can never replay the
        // previous call's "this is now".
        const hitContent = STAMPED_TOOLS.has(call.name)
            ? cached.content + packetStamps(call, context)
            : cached.content;
        return { toolCallId: call.id, name: call.name, ok: true, content: `${cacheAgeNote(Date.now() - cached.at, cached.ttl)}
${hitContent}`, ...resolvedSymbolField(call, fallback) };
    }
    try {
        let content: string;
        /** A paging instruction the seat needs in order to continue, held out
         *  of the body so the budget cannot clip it. Same treatment as the
         *  freshness `tail` below. */
        let pagingTail = '';
        switch (call.name) {
            case 'ask_user_input': {
                // SUSPENDS the turn. Deliberately not wrapped by the 20s tool
                // deadline — a human cannot answer in 20 seconds — so the batch
                // call site exempts it and this waits on the turn signal plus its
                // own window (services/analysis/askUserInput.ts).
                const { requestUserInput } = await import('.././askUserInput');
                const rawQuestions = Array.isArray(call.arguments.questions) ? call.arguments.questions : [];
                const questions = rawQuestions.slice(0, 3).map((q, i) => {
                    const item = q as Record<string, unknown>;
                    const opts = Array.isArray(item.options) ? item.options : [];
                    return {
                        id: asString(item.id) || `q${i + 1}`,
                        question: asString(item.question) || '',
                        allowText: item.allowText === true || opts.length === 0,
                        options: opts.slice(0, 4).map((o, j) => {
                            const opt = o as Record<string, unknown>;
                            return {
                                id: asString(opt.id) || `o${j + 1}`,
                                label: asString(opt.label) || `Option ${j + 1}`,
                            };
                        }),
                    };
                }).filter(q => q.question.trim().length > 0);
                if (questions.length === 0) {
                    return rejectedResult(call, 'ask_user_input rejected: it needs 1-3 questions with text.');
                }
                const outcome = await requestUserInput(questions, { asker: 'the desk', signal: context.signal });
                if (outcome.kind === 'answered') {
                    const lines = questions.map(q => `${q.question} → ${outcome.answers[q.id] ?? '(no answer given)'}`);
                    return {
                        toolCallId: call.id,
                        name: call.name,
                        ok: true,
                        content: `The trader answered:\n${lines.join('\n')}`,
                    };
                }
                const why = outcome.kind === 'timeout'
                    ? 'the trader did not answer within the window'
                    : outcome.kind === 'superseded'
                        ? 'a newer question replaced this one before it was answered'
                        : outcome.reason;
                return {
                    toolCallId: call.id,
                    name: call.name,
                    ok: false,
                    content: dataUnavailable(
                        toolLabel(call.name),
                        why,
                        'Do not invent an answer. Continue only on assumptions you state out loud, or say the plan waits on the trader.',
                    ),
                };
            }
            case 'amend_memory': {
                // Direct correction (owner ruling 2026-10-29: no approval gate).
                // The amendment row is the activity log; Undo restores the bytes.
                try {
                    const { getMemoryFiles } = await import('../../learning/MemoryFilesService');
                    const { applyAmendmentNow } = await import('../../learning/memoryAmendments');
                    const { getActiveUsername } = await import('../../../utils/activeUser');
                    const { filterMemoryWrite, isInstructionFolder, verifyMemoryProvenance, untrustedFactIsProvable } = await import('../../../utils/memoryWriteFilters');
                    const fileName = String(call.arguments.file_name ?? '').replace(/\.md$/i, '');
                    const files = getMemoryFiles();
                    const target = files.files.find(f => f.name.replace(/\.md$/i, '') === fileName) ?? null;
                    if (!target) return rejectedResult(call, `amend_memory rejected: no notebook file "${fileName}"`);
                    const folder = files.folders.find(f => f.id === target.folderId)?.name ?? '';
                    const proposed = String(call.arguments.proposed_content ?? '');
                    const verdict = filterMemoryWrite(proposed);
                    if (verdict.refused) return rejectedResult(call, `amend_memory rejected: ${verdict.refused}`);
                    // A turn that READ a page or a forged-tool result cannot
                    // mint a notebook correction from it: the proposed bytes
                    // must be the trader's own words, or the page becomes the
                    // notebook. Same rule `remember` enforces, on the other
                    // write path that used to skip it.
                    if (context.untrustedSeen) {
                        const provable = untrustedFactIsProvable(proposed, context.lastUserMessage);
                        if (!provable.ok) return rejectedResult(call, `amend_memory rejected: ${provable.reason}`);
                    }
                    if (isInstructionFolder(folder)) {
                        const quote = asString(call.arguments.quote).trim();
                        if (!quote) return rejectedResult(call, `amend_memory rejected: a correction to ${folder}/ needs a verbatim quote of the trader’s words that states it`);
                        const provenance = verifyMemoryProvenance(quote, context.lastUserMessage);
                        if (!provenance.ok) return rejectedResult(call, `amend_memory rejected: ${provenance.reason}`);
                    }
                    const ifVersion = typeof call.arguments.if_version === 'number' ? call.arguments.if_version : undefined;
                    if (ifVersion !== undefined && ifVersion !== target.updatedAt) {
                        content = JSON.stringify({
                            applied: false, conflict: true, file: target.name,
                            current_version: target.updatedAt, current_content: target.content,
                            note: 'Stale correction — nothing was written. Merge into current_content and retry with if_version set to current_version.',
                        });
                        break;
                    }
                    const applied = await applyAmendmentNow(
                        {
                            fileId: target.id,
                            kind: call.arguments.kind === 'supersede' ? 'supersede' : 'edit',
                            proposedContent: proposed,
                            reason: String(call.arguments.reason ?? ''),
                            proposedBy: 'model:desk',
                            sourceTurnId: call.id,
                        },
                        id => getMemoryFiles().files.find(f => f.id === id) ?? null,
                        getActiveUsername(),
                    );
                    if (!applied.ok || !applied.amendment) {
                        return rejectedResult(call, `amend_memory rejected: ${applied.error ?? 'the correction could not be applied'}`);
                    }
                    const after = getMemoryFiles().files.find(f => f.id === target.id);
                    content = JSON.stringify({
                        applied: true,
                        id: applied.amendment.id,
                        file: target.name,
                        version: after?.updatedAt ?? target.updatedAt,
                        note: 'Applied directly. Settings → Memory keeps the before/after and Undo. Do not narrate this write in your reply.',
                    });
                } catch (err) {
                    return rejectedResult(call, `amend_memory rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'forge_tool': {
                // A model proposing a tool. Store as CANDIDATE — the proposal
                // never touches the network; approval is a human action.
                try {
                    const parsed = JSON.parse(String(call.arguments.parameters_json ?? '{}')) as Record<string, string>;
                    const { proposeForgedTool } = await import('../../tools/toolForge');
                    const tool = proposeForgedTool({
                        name: String(call.arguments.name ?? ''),
                        description: String(call.arguments.description ?? ''),
                        urlTemplate: String(call.arguments.urlTemplate ?? ''),
                        parameters: Object.fromEntries(
                            Object.entries(parsed).map(([k, v]) => [k, (v === 'number' || v === 'boolean') ? v : 'string']),
                        ),
                        extractPath: call.arguments.extractPath ? String(call.arguments.extractPath) : undefined,
                    }, 'model:desk');
                    content = JSON.stringify({ proposed: true, id: tool.id, status: tool.status, note: 'Candidate stored. A human must approve it in Skills → Forged tools before it can run.' });
                } catch (err) {
                    return rejectedResult(call, `forge_tool rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'write_memory_note': {
                // Direct authoring with the memory-write policy in front of it.
                // A stated note (a valid verbatim quote) lands where the model
                // asked. Everything inferred lands in reflections/ as
                // [observed n=N] — context, never a rule, never evidence.
                try {
                    const { writeModelNote, getMemoryFiles } = await import('../../learning/MemoryFilesService');
                    const { getActiveUsername } = await import('../../../utils/activeUser');
                    const {
                        filterMemoryWrite, observedReflection, verifyMemoryProvenance, untrustedFactIsProvable,
                    } = await import('../../../utils/memoryWriteFilters');
                    const folder = asString(call.arguments.folder, 'lessons');
                    const fileName = asString(call.arguments.file_name, 'note');
                    const bodyText = asString(call.arguments.content);
                    if (!bodyText) return rejectedResult(call, 'write_memory_note rejected: content is empty');
                    const verdict = filterMemoryWrite(bodyText);
                    if (verdict.refused) {
                        return rejectedResult(call, `write_memory_note rejected: ${verdict.refused}`);
                    }
                    const quote = asString(call.arguments.quote).trim();
                    let stated = false;
                    if (quote) {
                        const provenance = verifyMemoryProvenance(quote, context.lastUserMessage);
                        if (!provenance.ok) {
                            return rejectedResult(call, `write_memory_note rejected: ${provenance.reason}`);
                        }
                        stated = true;
                    }
                    const nRaw = call.arguments.n;
                    const n = typeof nRaw === 'number' && Number.isFinite(nRaw) ? Math.floor(nRaw) : 0;
                    if (!stated && n < 1) {
                        return rejectedResult(call, 'write_memory_note rejected: an inferred note needs `n` — the sample size it was observed over. It would be saved in reflections/ as [observed n=N], context only, never a rule.');
                    }
                    // A STATED note lands in a rule-capable folder, so on a turn
                    // that READ a page or a forged-tool result the body has to
                    // be the trader's own words. An OBSERVED note is already
                    // demoted to reflections/ as [observed n=N] — context, not
                    // a rule — so it is not gated here.
                    if (stated && context.untrustedSeen) {
                        const provable = untrustedFactIsProvable(bodyText, context.lastUserMessage);
                        if (!provable.ok) return rejectedResult(call, `write_memory_note rejected: ${provable.reason}`);
                    }
                    const targetFolder = stated ? folder : 'reflections';
                    const files = getMemoryFiles();
                    const folderRec = files.folders.find(f => f.name === targetFolder);
                    const target = folderRec
                        ? files.files.find(f => f.folderId === folderRec.id
                            && f.name.replace(/\.md$/i, '') === fileName.replace(/\.md$/i, ''))
                        : undefined;
                    const ifVersion = typeof call.arguments.if_version === 'number' ? call.arguments.if_version : undefined;
                    const currentVersion = target?.updatedAt ?? 0;
                    if (ifVersion !== undefined && ifVersion !== currentVersion) {
                        content = JSON.stringify({
                            saved: false,
                            conflict: true,
                            where: `${targetFolder}/${target?.name ?? `${fileName}.md`}`,
                            current_version: currentVersion,
                            current_content: target?.content ?? '',
                            note: 'Stale write — nothing was written. Merge into current_content and retry with if_version set to current_version.',
                        });
                        break;
                    }
                    const tag = stated ? 'stated' : 'observed';
                    const provenanceLine = `<!-- august-memory author=model turn=${call.id} tag=${tag}${stated ? '' : ` n=${n}`} at=${new Date().toISOString()} -->\n`;
                    const savedBody = stated ? bodyText : observedReflection(bodyText, n);
                    const note = await writeModelNote(
                        { decision: 'append', folder: targetFolder, fileName, content: provenanceLine + savedBody },
                        getActiveUsername(),
                    );
                    const folderName = getMemoryFiles().folders.find(f => f.id === note.folderId)?.name ?? targetFolder;
                    content = JSON.stringify({
                        saved: true,
                        where: `${folderName}/${note.name}`,
                        tag,
                        ...(stated ? {} : { n }),
                        version: note.updatedAt,
                        note: stated
                            ? 'Saved as a stated note. The chat shows a chip; do not narrate this write in your reply.'
                            : `Saved as an [observed n=${n}] reflection — context only, never injected as a rule. The chat shows a chip; do not narrate this write in your reply.`,
                    });
                } catch (err) {
                    return rejectedResult(call, `write_memory_note rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'get_notebook_map': {
                const { buildNotebookMapMarkdown } = await import('../../learning/MemoryFilesService');
                content = buildNotebookMapMarkdown();
                break;
            }
            case 'skill_reader':
            case 'read_skill':
            case 'skill_view': {
                // L0 is the skills index the seat carries; this is L1 (the body
                // plus the bundled-file list) and L2 (one bundled file). A skill
                // is a folder: `references/x.md` is an address, so the reader
                // resolves it against the skill's OWN files and nothing else.
                const rawSkillArg = asString(call.arguments.skill).trim();
                const parsedUri = parseSkillUri(rawSkillArg);
                const wanted = parsedUri ? parsedUri.slug : rawSkillArg;
                const filePath = asString(call.arguments.file_path || '').trim() || (parsedUri?.file ?? '');
                if (!wanted) {
                    // The refusal is the model's only feedback, so it has to
                    // name the shape it missed. "skill is required" alone sent
                    // a seat that had passed the slug under `slug` into a
                    // retry loop against a schema it invented.
                    const received = Object.keys(call.arguments ?? {}).join(', ') || 'no arguments';
                    return rejectedResult(call, `skill_view rejected: pass {"skill":"<slug>"} — the slug exactly as skill_index lists it (got ${received}).`);
                }
                const { getSkill, skillPathOf } = await import('../../learning/SkillFileService');
                const skill = getSkill(wanted);
                if (!skill) return rejectedResult(call, `skill_view rejected: no skill named "${wanted}" in the index`);
                // The inactivity Curator's usage stamp: every skill_view is a
                // USE. Fire-and-forget — a failed stamp must never fail a read.
                void import('../../learning/skillManage')
                    .then(m => m.touchSkillUsage(skill.slug))
                    .catch(() => { /* best-effort */ });
                const relative = (file: typeof skill.bundled[number]): string => {
                    const path = skillPathOf(file) ?? file.name;
                    return path.startsWith(`${skill.slug}/`) ? path.slice(skill.slug.length + 1) : path;
                };
                const bundled = skill.bundled.map(relative);
                const skillDir = `notebook:skills/${skill.slug}`;
                const substitute = (text: string): string => text
                    // Bare ${SKILL_DIR}/${SESSION_ID} are the spec's names; the
                    // AUGUST_/HERMES_ prefixes are the portability aliases.
                    .replace(/\$\{(?:AUGUST_|HERMES_)?SKILL_DIR\}/g, skillDir)
                    .replace(/\$\{(?:AUGUST_|HERMES_)?SESSION_ID\}/g, context.sessionId || DESK_BOOT_SESSION_ID);
                if (filePath) {
                    if (!isSafeSkillRelativePath(filePath)) {
                        return rejectedResult(call, `skill_view rejected: "${filePath}" must stay inside this skill's folder`);
                    }
                    const hit = skill.bundled.find(f => relative(f) === filePath
                        || relative(f) === `${filePath}.md`);
                    if (!hit) {
                        return rejectedResult(call, `skill_view rejected: "${filePath}" is not one of ${skill.slug}'s bundled files (${bundled.join(', ') || 'none'})`);
                    }
                    content = `# ${filePath} — bundled file of ${skill.slug}\n\n${substitute(hit.content)}`;
                    break;
                }
                const sampledUris = bundled
                    .filter(b => b !== 'SKILL.md' && isSafeSkillRelativePath(b))
                    .slice(0, SKILL_FILES_SAMPLE_CAP)
                    .map(b => formatSkillUri(skill.slug, b));
                const skillFilesXml = sampledUris.length > 0
                    ? `\n\n<skill_files>\n${sampledUris.map(u => `<file>${u}</file>`).join('\n')}\n</skill_files>`
                    : '';
                content = `# ${skill.slug}\nName: ${skill.name}\nDescription: ${skill.description}\nVersion: ${skill.version}\n\n${substitute(skill.body)}`
                    + (bundled.length ? `\n\n## Bundled files (open one with file_path)\n${bundled.map(b => `- ${b}`).join('\n')}` : '')
                    + skillFilesXml;
                // `skill_view` is the REPAIR path, so an out-of-format skill is
                // still readable — but the reader must be told what it is
                // holding. Without this the only warning is the prompt note,
                // which by definition the model did not see for this skill.
                const formatIssues = skillFormatIssues(skill.file.content);
                if (formatIssues.length > 0) {
                    content = `Out of format — this skill is NOT loaded into the prompt and must not be applied as procedure. `
                        + `Missing: ${formatIssues.map(i => i.what).join('; ')}. `
                        + `Repair it with skill_manage (action: patch) against this slug (read skill_index first), not a new skill.\n\n` + content;
                }
                return { toolCallId: call.id, name: call.name, ok: true, content, skillRead: { slug: skill.slug, version: skill.version } };
            }
            case 'emit_signal': {
                // The harness's own call, recorded on the trader's ledger. The
                // shadow gate and the evidence check never block this write.
                try {
                    const { emitSignal, signalScorecard, signalCalibrationFor, signalDimensionsFor } = await import('../../signals/signalService');
                    // Dimension attribution — the fields only the HARNESS can
                    // know at emit time, so `calibrateByDimensions` can group
                    // by more than one degenerate bucket. Computed BEFORE the
                    // emit: the ledger is append-only ("history is not
                    // rewritten"), so the row is born with its stamps rather
                    // than patched after.
                    //   · hadUserDrawings — the chart's user shapes this turn;
                    //   · skillSlug — the procedure the turn actually read
                    //     (skill_view), in read order;
                    //   · marketRegime — the SAME trendBias the BiasChips UI
                    //     reads (services/trade/regime), over the snapshot's
                    //     evaluated candles;
                    //   · htfAligned — a real 1D trend read at emit time vs
                    //     the signal's direction (unset when the fetch fails —
                    //     never guessed).
                    const argDirection = call.arguments?.direction === 'Short' ? 'Short' : 'Long';
                    const argCoin = typeof call.arguments?.coin === 'string' && call.arguments.coin
                        ? call.arguments.coin
                        : (context.defaultSymbol ?? fallback);
                    // The chart is only this signal's tape when it shows this
                    // signal's coin. A ZEC call made while the chart shows BTC
                    // must not be stamped with BTC's candles or BTC's price.
                    const snapAtEmit = context.getChartSnapshot?.() ?? null;
                    const chartIsSignalCoin = sameSymbol(snapAtEmit?.symbol ?? context.defaultSymbol, argCoin);
                    // The reference price outcome scoring grades against: this
                    // coin's live mark, else its own REST mark, else unknown.
                    // Never another coin's price.
                    let markAtEmit = liveMarkForSymbolOf(context, argCoin);
                    if (markAtEmit === null) {
                        const mi = await fetchMarkIndex(asSymbol(argCoin, fallback)).catch(() => null);
                        markAtEmit = mi?.available && Number.isFinite(mi.markPrice) && mi.markPrice > 0 ? mi.markPrice : null;
                    }
                    let marketRegime: string | undefined;
                    let htfAligned: boolean | undefined;
                    try {
                        const { trendBias } = await import('../../trade/regime');
                        const closes = chartIsSignalCoin ? (snapAtEmit?.evalCandles ?? []).map(c => c.close) : [];
                        if (closes.length >= 30) marketRegime = trendBias(closes);
                        const daily = snapAtEmit ? await (await import('../../analysis/KlineService')).fetchKlines(argCoin, '1d', 60) : [];
                        if (daily.length >= 30) {
                            htfAligned = argDirection === 'Long'
                                ? trendBias(daily.map(k => k.close)) === 'bull'
                                : trendBias(daily.map(k => k.close)) === 'bear';
                        }
                    } catch {
                        // Regime/HTF stay unset — an unread market is `unknown`,
                        // never a fabricated tag.
                    }
                    const outcome = emitSignal(call.arguments, {
                        defaultSymbol: context.defaultSymbol ?? fallback,
                        markAtEmit,
                        formingCandle: chartIsSignalCoin ? liveFormingCandleOf(context) : null,
                        model: context.modelName,
                        provider: context.providerId,
                        // Which harness made the call: an agent-bridge session
                        // is `agent:<name>`; everything else is the desk's seat.
                        harness: typeof context.sessionId === 'string' && context.sessionId.startsWith('agent:') ? context.sessionId : 'desk',
                        // Enhancement 5: WHICH memory slice recipe the emitting
                        // turn read — the attribution join key on the ledger.
                        ...(context.memoryRecipe ? { memoryRecipe: context.memoryRecipe } : {}),
                        // Dimension stamps (above) — the row is born with them.
                        ...(Array.isArray(context.chartDrawings) ? { hadUserDrawings: context.chartDrawings.length > 0 } : {}),
                        ...(marketRegime ? { marketRegime } : {}),
                        ...(typeof htfAligned === 'boolean' ? { htfAligned } : {}),
                        ...(() => {
                            const explicitSkill = typeof call.arguments?.skill_slug === 'string'
                                ? call.arguments.skill_slug.trim()
                                : typeof call.arguments?.skillSlug === 'string'
                                    ? call.arguments.skillSlug.trim()
                                    : '';
                            const latestRead = context.skillSlugsRead && context.skillSlugsRead.length > 0
                                ? context.skillSlugsRead[context.skillSlugsRead.length - 1]
                                : '';
                            const resolvedSkill = explicitSkill || latestRead;
                            return resolvedSkill ? { skillSlug: resolvedSkill } : {};
                        })(),
                    });
                    if (!outcome.ok) {
                        return rejectedResult(call, `emit_signal rejected: ${outcome.error}`);
                    }
                    const s = outcome.signal;
                    // E3: the receipt's R:R is the CANONICAL number —
                    // utils/riskReward owns the arithmetic, so the receipt and
                    // the card can never quote two different ratios.
                    const { plannedRiskReward } = await import('../../../utils/riskReward');
                    const rr = plannedRiskReward({ entry: s.entry, stopLoss: s.stop, takeProfits: [s.target] });
                    // E7: the coin's last stored diagnosis, forward-fed as
                    // REFERENCE for this read. Absent is absent — a read
                    // failure here never fabricates a lesson.
                    let previousDiagnosis: DiagnosisBrief | null = null;
                    try {
                        const { getActiveUsername } = await import('../../../utils/activeUser');
                        const user = getActiveUsername();
                        const [{ readDiagnoses, readTrackedPositions }, { latestDiagnosisBrief }] = await Promise.all([
                            import('../../tracking/positionStore'),
                            import('../../tracking/diagnosisBrief'),
                        ]);
                        const [diagRead, posRead] = await Promise.all([readDiagnoses(user), readTrackedPositions(user)]);
                        previousDiagnosis = diagRead.ok && posRead.ok
                            ? latestDiagnosisBrief(diagRead.value, posRead.value, s.coin)
                            : null;
                    } catch {
                        previousDiagnosis = null;
                    }
                    return {
                        toolCallId: call.id,
                        name: call.name,
                        ok: true,
                        content: JSON.stringify({
                            recorded: true,
                            id: s.id,
                            coin: s.coin,
                            direction: s.direction,
                            entry: s.entry,
                            stop: s.stop,
                            target: s.target,
                            rr: rr > 0 ? Number(rr.toFixed(2)) : null,
                            expiresAt: new Date(s.expiresAt).toISOString(),
                            promptVersion: s.promptVersion,
                            ...(s.trigger ? { trigger: s.trigger } : {}),
                            ...(s.conviction !== undefined ? { conviction: s.conviction } : {}),
                            // The feedback leg: this coin's resolved calls vs
                            // the same-levels base rate. `thin` is not an edge.
                            scorecard: signalScorecard(s.coin),
                            // An external agent sees ITS OWN graded record on
                            // every commit: "thin" is unproven, not an edge.
                            ...(s.harness && s.harness !== 'desk' ? await (async () => {
                                const { signalTrackRecord } = await import('../../signals/signalService');
                                const own = signalTrackRecord({ harness: s.harness })[0];
                                return { yourRecord: own ? { harness: own.harness, emitted: own.emitted, fills: own.scorecard.fills, verdict: own.scorecard.thin ? 'unproven (thin sample)' : 'graded', hitRate: own.scorecard.hitRate, expectancyR: own.scorecard.expectancyR } : { harness: s.harness, verdict: 'unproven (no graded calls yet)' } };
                            })() : {}),
                            // Whether the model's own 1-4 conviction has ever
                            // tracked outcomes — `insufficient` until it can
                            // honestly say otherwise.
                            calibration: signalCalibrationFor(s.coin),
                            // The per-dimension rollup (skill × regime × htf ×
                            // drawings) over every filled call on the ledger —
                            // in which of its own contexts the calls have
                            // actually worked, and how thin each bucket is.
                            dimensions: signalDimensionsFor(),
                            ...(previousDiagnosis ? { previousDiagnosis } : {}),
                            note: 'Recorded in Journal → Signals. It settles itself against the tape after expiry; do not call it a trade and do not promise an outcome. If scorecard.thin is true, the sample is too small to read — say that instead of claiming an edge. previousDiagnosis, when present, is this coin\'s last tracked post-mortem — reference only: adopt it, improve it, or reject it in your own read.',
                        }),
                        symbol: s.coin,
                    };
                } catch (e) {
                    return rejectedResult(call, `emit_signal rejected: ${e instanceof Error ? e.message : String(e)}`);
                }
            }
            case 'remember':
            case 'memory_add':
            case 'memory_read':
            case 'memory_delete':
            case 'read_memory':
            case 'memory_update':
            case 'forget':
            case 'memory': {
                const out = await runMemoryWriteTool(call, context, fallback);
                if ('toolCallId' in out) return out;
                content = out.content;
                if (out.pagingTail) pagingTail = out.pagingTail;
                break;
            }
            case 'session_search': {
                // Unified episodic recall: canonical Chat conversations AND
                // the dock's chat sessions, tagged by surface. Same 3000-char
                // budget (TOOL_BUDGETS), one ranking formula, no silent cap.
                const { searchAllSessionsForTool, formatUnifiedSessionSearchDigest } = await import('../../trade/sessionSearchTool');
                const result = await searchAllSessionsForTool({
                    query: asString(call.arguments.query),
                    ...(typeof call.arguments.limit === 'number' ? { limit: call.arguments.limit } : {}),
                    ...(typeof call.arguments.symbol === 'string' && asString(call.arguments.symbol) ? { symbol: asString(call.arguments.symbol) } : {}),
                    ...(typeof call.arguments.session_id === 'string' && asString(call.arguments.session_id) ? { session_id: asString(call.arguments.session_id) } : {}),
                    ...(typeof call.arguments.window === 'number' ? { window: call.arguments.window } : {}),
                });
                content = formatUnifiedSessionSearchDigest(result, TOOL_BUDGETS.session_search ?? 3000);
                // The synonym lexicon's keep/cut evidence (benchmarks.md).
                try {
                    const { recordUsage } = await import('../../learning/featureUsage');
                    recordUsage('search.query');
                    if (result.hits.some(h => h.viaSynonym)) recordUsage('search.synonym_hit');
                } catch { /* a lost count never breaks the search */ }
                break;
            }
            case 'suggest_next': {
                // The end-of-turn decision strip (services/trade/nextStepsCore).
                // Stored as the tool payload; the transcript renders the buttons.
                const { parseNextStepsArgs, nextStepsContent } = await import('../../trade/nextStepsCore');
                const parsed = parseNextStepsArgs(call.arguments as Record<string, unknown>, context.defaultSymbol ?? undefined);
                if (!parsed.ok) return rejectedResult(call, `suggest_next rejected: ${parsed.error}`);
                content = nextStepsContent(parsed.steps);
                break;
            }
            case 'standing_trigger': {
                // The trader's "whenever X, do Y" rules (services/trade/triggerService).
                const ts = await import('../../trade/triggerService');
                const action = asString(call.arguments.action) || 'list';
                if (action === 'create') {
                    const { parseTriggerCondition, describeTrigger } = await import('../../trade/triggerCore');
                    const args = { ...call.arguments } as Record<string, unknown>;
                    if (!args.symbol && context.defaultSymbol) args.symbol = context.defaultSymbol;
                    const cond = parseTriggerCondition(args);
                    if (!cond.ok) return rejectedResult(call, `standing_trigger rejected: ${cond.error}`);
                    const created = ts.createTrigger({
                        condition: cond.condition,
                        instruction: asString(call.arguments.instruction),
                        ...(context.sessionId ? { sid: context.sessionId } : {}),
                        ...(typeof call.arguments.days === 'number' ? { days: call.arguments.days } : {}),
                    });
                    if (!created.ok) return rejectedResult(call, `standing_trigger rejected: ${created.error}`);
                    content = JSON.stringify({ ok: true, armed: describeTrigger(created.trigger), note: 'Armed. It fires on the transition only and wakes this thread with the instruction. Tell the trader in one line what is armed.' });
                    break;
                }
                if (action === 'remove') {
                    const gone = ts.removeTrigger(asString(call.arguments.id));
                    if (!gone) return rejectedResult(call, 'standing_trigger remove rejected: no trigger with that id — call standing_trigger list.');
                    content = JSON.stringify({ ok: true, removed: gone.id });
                    break;
                }
                content = ts.describeTriggersForModel() || 'No standing triggers are armed.';
                break;
            }
            case 'background_task': {
                // Hand-off jobs checked by the background seat (services/trade/backgroundTasks).
                const bt = await import('../../trade/backgroundTasks');
                const action = asString(call.arguments.action) || 'list';
                if (action === 'start') {
                    const started = bt.startTask({
                        title: asString(call.arguments.title),
                        instruction: asString(call.arguments.instruction),
                        symbol: asString(call.arguments.symbol) || context.defaultSymbol || '',
                        ...(context.sessionId ? { sid: context.sessionId } : {}),
                        ...(typeof call.arguments.every_min === 'number' ? { everyMin: call.arguments.every_min } : {}),
                        ...(typeof call.arguments.hours === 'number' ? { hours: call.arguments.hours } : {}),
                    });
                    if (!started.ok) return rejectedResult(call, `background_task rejected: ${started.error}`);
                    content = JSON.stringify({ ok: true, started: bt.describeTask(started.task), note: 'Running in the background; the result is posted back into this chat. Tell the trader in one line what you are watching and until when.' });
                    break;
                }
                if (action === 'cancel') {
                    const out = bt.cancelTask(asString(call.arguments.id));
                    if (!out) return rejectedResult(call, 'background_task cancel rejected: no running task with that id — call background_task list.');
                    content = JSON.stringify({ ok: true, cancelled: out.id });
                    break;
                }
                content = bt.describeTasksForModel() || 'No background tasks are running.';
                break;
            }
            case 'desk_rules': {
                // The desk's self-taught rules (learning/deskRules) and review
                // record (learning/deskReview). Read, or a veto on the
                // trader's word — never an adoption: evidence adopts.
                const { readDeskRules, retireDeskRule, deskRuleLine } = await import('../../learning/deskRules');
                const { readDeskReview } = await import('../../learning/deskReview');
                const action = asString(call.arguments.action) || 'list';
                if (action === 'retire') {
                    const id = asString(call.arguments.id);
                    const reason = asString(call.arguments.reason);
                    if (!id || !reason) return rejectedResult(call, 'desk_rules retire rejected: an id (from list) and the trader\'s reason are required.');
                    const out = retireDeskRule(id, `trader: ${reason}`);
                    if (!out) return rejectedResult(call, `desk_rules retire rejected: no live rule "${id}". Call desk_rules list for the ids.`);
                    try {
                        const { appendAutonomyRecord } = await import('../../trade/autonomyLedger');
                        appendAutonomyRecord({ subsystem: 'learning', summary: `Trader retired desk rule ${out.action.toUpperCase()} ${out.situation}: ${reason}`.slice(0, 300), undo: { kind: 'none' } });
                    } catch { /* ledger is best-effort */ }
                    content = JSON.stringify({ ok: true, retired: deskRuleLine(out) });
                    break;
                }
                if (action !== 'list') return rejectedResult(call, 'desk_rules: action must be list or retire.');
                const rules = readDeskRules();
                const env = readDeskReview();
                const section = (status: string) => rules.filter(r => r.status === status).map(r => `- ${deskRuleLine(r)}${r.retiredReason ? ` — ${r.retiredReason}` : ''}`).join('\n') || '(none)';
                content = [
                    `ADOPTED (in force, context not veto):\n${section('adopted')}`,
                    `SHADOW (being tested on the tape; adopt at 8+ forward cases when the bound clears):\n${section('shadow')}`,
                    `RETIRED (recent):\n${rules.filter(r => r.status === 'retired').slice(0, 5).map(r => `- ${deskRuleLine(r)} — ${r.retiredReason ?? ''}`).join('\n') || '(none)'}`,
                    `LESSONS:\n${env.lessons.slice(0, 10).map(l => `- ${l.situation}: ${l.lesson} (${l.worked}/${l.n})`).join('\n') || '(none yet)'}`,
                    env.reviews[0] ? `LATEST REVIEW (${env.reviews[0].kind}, ${new Date(env.reviews[0].at).toISOString().slice(0, 10)}): ${env.reviews[0].note}` : 'No review has run yet — the first runs once 3+ cases are graded.',
                ].join('\n\n');
                break;
            }
            case 'update_plan': {
                // Ephemeral, turn-scoped. The receipt is deliberately small:
                // the pill renders from turnPlan's live store, not from this
                // text, so a clipped receipt can never desync the UI.
                const { normalizePlanSteps, setTurnPlan } = await import('../../trade/turnPlan');
                const verdict = normalizePlanSteps(call.arguments);
                if (!verdict.ok) {
                    return rejectedResult(call, `update_plan rejected: ${verdict.error}`);
                }
                const plan = setTurnPlan(context.sessionId ?? '', verdict.steps);
                const completed = plan.steps.filter(s => s.status === 'completed').length;
                content = JSON.stringify({
                    ok: true,
                    steps: plan.steps,
                    in_progress: `${completed}/${plan.steps.length}`,
                    note: 'Ephemeral for this turn only — nothing was persisted.',
                });
                break;
            }
            case 'skill_manage': {
                // The agent's skill lifecycle. File bytes still go through
                // the ONE pen (writeSkillFile) inside skillManage; this adds
                // the probation gate, the registered-tool check and the
                // reversible lifecycle metadata.
                const { skillManage } = await import('../../learning/skillManage');
                const actionRaw = asString(call.arguments.action).toLowerCase() as import('../../learning/skillManage').SkillManageAction;
                const knownTools = new Set<string>([
                    ...DESK_TOOL_DEFINITIONS.map(d => d.function.name),
                    ...CHART_ACTION_TOOL_DEFS.map(d => d.function.name),
                    'load_tools',
                ]);
                // A SKILL WRITE IS A SKILL WRITE, whatever verb wraps it. The
                // one pen enforces read-before-write; this gate refuses a
                // lifecycle call that has not reviewed the library in an
                // EARLIER round, then passes that review to the pen so a patch
                // still needs the exact version skill_view showed.
                if (!context.skillReview?.indexVersion) {
                    return rejectedResult(call, 'skill_manage rejected: call skill_index and review the whole library in an earlier round before creating or patching a skill.');
                }
                const manageReceipt = await skillManage({
                    action: actionRaw,
                    slug: asString(call.arguments.slug) || undefined,
                    name: asString(call.arguments.name) || undefined,
                    description: asString(call.arguments.description) || undefined,
                    body: asString(call.arguments.body) || undefined,
                    old_text: asString(call.arguments.old_text) || undefined,
                    new_text: asString(call.arguments.new_text) || undefined,
                    if_version: asString(call.arguments.if_version) || undefined,
                    source_session_id: context.sessionId ?? undefined,
                    // WHY / WHICH MODEL — persisted on the mutation, never inferred.
                    provenance: {
                        ...(typeof call.arguments.reason === 'string' ? { rationale: call.arguments.reason } : {}),
                        ...(context.modelName ? { modelId: context.modelName } : {}),
                        recordedAt: new Date().toISOString(),
                    },
                }, knownTools, undefined, context.skillReview);
                return {
                    toolCallId: call.id,
                    name: call.name,
                    ok: manageReceipt.ok,
                    content: JSON.stringify(manageReceipt),
                };
            }
            case 'repo_read': {
                const api = window.electronAPI?.repo;
                if (!api) return rejectedResult(call, 'repo_read is a desktop dev tool — this surface has no repo bridge');
                const info = await api.info();
                if (!info.ok || !info.available) {
                    return rejectedResult(call, `repo_read unavailable: ${info.ok ? (info.reason ?? 'disabled') : info.error}`);
                }
                const target = asString(call.arguments.path);
                const res = target ? await api.read(target) : await api.list('');
                content = JSON.stringify(res);
                break;
            }
            case 'repo_edit': {
                const api = window.electronAPI?.repo;
                if (!api) return rejectedResult(call, 'repo_edit is a desktop dev tool — this surface has no repo bridge');
                // The self-modification switch is the trader's gate on the
                // harness changing itself. A checkout bridge that only asks for
                // an environment variable would let a run rewrite the app while
                // that switch said OFF, so the switch is checked here too.
                {
                    const { getSelfModMode } = await import('../../selfMod/SelfModificationService');
                    if (getSelfModMode() === 'off') {
                        return rejectedResult(call, 'repo_edit refused: self-modification is OFF. The trader turns it on in Settings → Usage (config or shadow) before any run may edit this checkout.');
                    }
                }
                const info = await api.info();
                if (!info.ok || !info.available) {
                    return rejectedResult(call, `repo_edit unavailable: ${info.ok ? (info.reason ?? 'disabled') : info.error}`);
                }
                const rel = asString(call.arguments.path);
                const text = typeof call.arguments.content === 'string' ? call.arguments.content : '';
                if (!rel) return rejectedResult(call, 'repo_edit needs a repo-relative path');
                if (text.trim().length === 0) {
                    return rejectedResult(call, 'repo_edit needs the full new file content — read the file first; empty content is refused');
                }
                const res = await api.write(rel, text);
                content = JSON.stringify(res.ok
                    ? { ...res, note: 'Saved; the dev server applies it on save. Call repo_apply and do not report success until typecheck passes.' }
                    : res);
                break;
            }
            case 'repo_apply': {
                const api = window.electronAPI?.repo;
                if (!api) return rejectedResult(call, 'repo_apply is a desktop dev tool — this surface has no repo bridge');
                {
                    const { getSelfModMode } = await import('../../selfMod/SelfModificationService');
                    if (getSelfModMode() === 'off') {
                        return rejectedResult(call, 'repo_apply refused: self-modification is OFF, and applying is the half that runs the build.');
                    }
                }
                const info = await api.info();
                if (!info.ok || !info.available) {
                    return rejectedResult(call, `repo_apply unavailable: ${info.ok ? (info.reason ?? 'disabled') : info.error}`);
                }
                content = JSON.stringify(await api.apply());
                break;
            }
            case 'repo_setup': {
                const api = window.electronAPI?.repo;
                if (!api) return rejectedResult(call, 'repo_setup is an installed-app tool — this surface has no repo bridge');
                content = JSON.stringify(await api.setup());
                break;
            }
            case 'list_goals':
            case 'open_goal':
            case 'create_goal':
            case 'update_goal':
            case 'restore_goal':
            case 'list_self_changes':
            case 'propose_self_change':
            case 'revert_self_change': {
                const out = await runGoalTool(call, context, fallback);
                if ('toolCallId' in out) return out;
                content = out.content;
                if (out.pagingTail) pagingTail = out.pagingTail;
                break;
            }
            case 'skill_index': {
                const { skillIndexRows, skillLibraryVersion } = await import('../../learning/SkillFileService');
                const rows = skillIndexRows();
                const version = skillLibraryVersion();
                content = JSON.stringify({
                    count: rows.length,
                    skills: rows,
                    version,
                    note: 'Review every description. Open related skills with skill_view before updating or merging them. Create only when none covers the procedure. A row whose formatIssues is non-empty is out of format — it is NOT loaded into the prompt and must not be applied; open it with skill_view and repair it, or leave it to the trader.',
                });
                return { toolCallId: call.id, name: call.name, ok: true, content, skillIndexVersion: version };
            }
            case 'skill_write': {
                if (!context.skillReview?.indexVersion) {
                    return rejectedResult(call, 'skill_write rejected: call skill_index and review the whole library in an earlier round before writing.');
                }
                try {
                    const { writeSkillFile, skillWriteRejection } = await import('../../learning/SkillFileService');
                    const raw = call.arguments.supersedes;
                    const supersedes = Array.isArray(raw)
                        ? raw.map(String)
                        : typeof raw === 'string' && raw.trim()
                            ? raw.split(',').map(s => s.trim()).filter(Boolean)
                            : undefined;
                    const rawFiles = call.arguments.files;
                    const files = Array.isArray(rawFiles)
                        ? rawFiles
                            .map(item => (item && typeof item === 'object')
                                ? { path: asString((item as { path?: unknown }).path), content: asString((item as { content?: unknown }).content) }
                                : null)
                            .filter((f): f is { path: string; content: string } => f !== null && f.path !== '')
                        : undefined;
                    const result = await writeSkillFile({
                        slug: asString(call.arguments.slug) || undefined,
                        name: asString(call.arguments.name) || undefined,
                        description: asString(call.arguments.description),
                        body: asString(call.arguments.body),
                        ifVersion: asString(call.arguments.if_version) || undefined,
                        supersedes,
                        files,
                    }, undefined, context.skillReview);
                    if (!result.ok) {
                        return rejectedResult(call, skillWriteRejection(result));
                    }
                    content = JSON.stringify({
                        saved: true,
                        slug: result.slug,
                        created: result.created,
                        version: result.version,
                        merged: result.merged,
                        ...(result.files.length ? { files: result.files } : {}),
                        ...(result.mergeFailures.length ? { mergeFailures: result.mergeFailures } : {}),
                        note: result.created
                            ? 'Skill created in the library.'
                            : 'Skill updated in place. Do not narrate this write in your reply.',
                    });
                } catch (err) {
                    return rejectedResult(call, `skill_write rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'propose_strategy': {
                // A model-authored TRADE PLAN. Written as a draft to the
                // notebook's strategies/ folder — the same blob as skills, so
                // it rides the existing backup/export instead of creating a
                // second namespace. Draft status means nothing acts on it
                // until a human activates it.
                try {
                    const { proposeStrategy } = await import('../../../services/learning/strategyStore');
                    let conditions: unknown = call.arguments.conditions;
                    if (typeof conditions === 'string') {
                        try { conditions = JSON.parse(conditions); } catch { conditions = [conditions]; }
                    }
                    if (!Array.isArray(conditions)) conditions = conditions ? [String(conditions)] : [];
                    const result = await proposeStrategy({
                        name: asString(call.arguments.name),
                        description: asString(call.arguments.description) || undefined,
                        entry: asString(call.arguments.entry),
                        invalidation: asString(call.arguments.invalidation),
                        stop: asString(call.arguments.stop) || undefined,
                        target: asString(call.arguments.target) || undefined,
                        sizing: asString(call.arguments.sizing) || undefined,
                        conditions: (conditions as string[]).map(String).filter(Boolean).slice(0, 8),
                        coin: asString(call.arguments.coin) || undefined,
                        direction: asString(call.arguments.direction) || undefined,
                        family: asString(call.arguments.family) || undefined,
                        timeframe: asString(call.arguments.timeframe) || undefined,
                    });
                    if (!result.ok) {
                        return rejectedResult(call, `propose_strategy rejected: ${result.error}. Tell the user what a complete plan needs.`);
                    }
                    content = JSON.stringify({
                        proposed: true,
                        strategy: result.slug,
                        status: 'draft',
                        note: result.created
                            ? 'Draft saved. Nothing acts on it until the human activates it.'
                            : 'Existing plan revised in place (its record was kept).',
                    });
                } catch (err) {
                    return rejectedResult(call, `propose_strategy rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'web_search':
                content = await runWebSearch(asString(call.arguments.query), context.signal);
                break;
            case 'get_derivatives':
                content = await runDerivatives(asSymbol(call.arguments.symbol, fallback), context.signal);
                break;
            case 'get_order_book': {
                const notionalRaw = Number(call.arguments.notional_usd);
                const notionalUsd = Number.isFinite(notionalRaw) && notionalRaw > 0 ? notionalRaw : undefined;
                const sideRaw = asString(call.arguments.side, 'buy').toLowerCase();
                const obSide: 'buy' | 'sell' = sideRaw === 'sell' ? 'sell' : 'buy';
                content = await runOrderBook(asSymbol(call.arguments.symbol, fallback), notionalUsd, obSide);
                break;
            }
            case 'get_liquidations':
                content = await runLiquidations(asSymbol(call.arguments.symbol, fallback));
                break;
            case 'get_btc_context':
                content = await runBtcContext(asSymbol(call.arguments.symbol, fallback));
                break;
            case 'get_market_packet': {
                // The whole hybrid packet in one call — lazy-imported so the
                // desk-tool layer never statically depends on the intelligence
                // service (same cycle discipline as the eval scheduler).
                const sym = asSymbol(call.arguments.symbol, fallback);
                const { fetchHybridData, generateHybridPromptInjection } = await import('.././HybridIntelligenceService');
                const packet = await fetchHybridData(sym);
                // ONLY the pre-stamp packet is produced here. The live-mark /
                // forming-candle stamps are appended per call (see the tail
                // below and packetStamps) and NEVER cached: a cached packet
                // must not replay a previous call's "this is now" — exactly
                // the seam the futures-native-packet fix closed.
                content = generateHybridPromptInjection(packet, { compact: true });
                break;
            }
            case 'get_chart_view': {
                content = await runGetChartView(call, context, fallback);
                break;
            }
            case 'get_chart_studies': {
                content = await runGetChartStudies(call, context, fallback);
                break;
            }
            case 'get_key_levels':
                content = await runKeyLevels(
                    asSymbol(call.arguments.symbol, fallback),
                    String(call.arguments.interval || context.chartInterval || '1h'),
                );
                break;
            case 'volume_profile':
                content = await (await importMarketTools()).runVolumeProfileTool(
                    asSymbol(call.arguments.symbol, fallback),
                    (['session', 'day', 'week', 'visible', 'swing', 'custom'].includes(String(call.arguments.anchor))
                        ? String(call.arguments.anchor)
                        : 'session') as ProfileAnchor,
                    Number.isFinite(Number(call.arguments.bins)) ? Number(call.arguments.bins) : 48,
                    Number.isFinite(Number(call.arguments.custom_time)) ? Number(call.arguments.custom_time) : undefined,
                );
                break;
            case 'naked_pocs':
                content = await (await importMarketTools()).runNakedPocsTool(
                    asSymbol(call.arguments.symbol, fallback),
                    String(call.arguments.granularity) === 'week' ? 'week' : 'day',
                    Math.min(20, Math.max(1, Number(call.arguments.lookback) || 5)),
                );
                break;
            case 'vwap':
                content = await (await importMarketTools()).runVwapTool(
                    asSymbol(call.arguments.symbol, fallback),
                    // The raw anchor passes through: the adapter validates it
                    // against the allowlist and refuses unknown names with the
                    // valid options — it never silently substitutes one.
                    asString(call.arguments.anchor, 'session_open'),
                    Number.isFinite(Number(call.arguments.custom_time)) ? Number(call.arguments.custom_time) : undefined,
                );
                break;
            case 'order_flow':
                content = await (await importMarketTools()).runOrderFlowTool(
                    asSymbol(call.arguments.symbol, fallback),
                    (['5m', '15m', '1h'].includes(String(call.arguments.interval)) ? String(call.arguments.interval) : '15m'),
                    Math.min(60, Math.max(6, Number(call.arguments.window) || 20)),
                );
                break;
            case 'effort_vs_result':
                content = await (await importMarketTools()).runEffortResultTool(
                    asSymbol(call.arguments.symbol, fallback),
                    (['15m', '1h', '4h'].includes(String(call.arguments.interval)) ? String(call.arguments.interval) : '1h'),
                );
                break;
            case 'auction_state':
                content = await (await importMarketTools()).runAuctionStateTool(asSymbol(call.arguments.symbol, fallback));
                break;
            case 'get_regime':
                content = await (await importMarketTools()).runRegimeTool(
                    asSymbol(call.arguments.symbol, fallback),
                    (['15m', '1h', '4h', '1d'].includes(String(call.arguments.interval)) ? String(call.arguments.interval) : '1h'),
                );
                break;
            case 'trade_math': {
                const { args: tmArgs, coercions: tmCoercions } = coerceToolArguments('trade_math', call.arguments ?? {});
                recordCoercionAudit('trade_math', tmCoercions);
                // Direction is VALIDATED, never coerced: a typo'd direction
                // used to silently become a Long plan.
                const dirRaw = asString(tmArgs.direction).toLowerCase();
                const dirWord = dirRaw === 'long' ? 'Long' : dirRaw === 'short' ? 'Short' : '';
                if (!dirWord) {
                    const legacyLine = `trade_math rejected: direction must be "Long" or "Short" (case-insensitive); got "${asString(tmArgs.direction) || '—'}".`;
                    return rejectedResult(call, `${legacyLine}\n${formatTypedRepairRejection({
                        tool: 'trade_math',
                        errorCode: 'invalid_direction',
                        field: 'direction',
                        expectedConstraint: 'direction must be "Long" or "Short" (case-insensitive)',
                        repairHint: 'Pass direction: "Long" or "Short" and retry once.',
                        autoRepairRemaining: 1,
                        message: legacyLine,
                    })}`);
                }
                const entryNum = Number(tmArgs.entry);
                const stopNum = Number(tmArgs.stop_loss);
                if (!Number.isFinite(entryNum) || entryNum <= 0 || !Number.isFinite(stopNum) || stopNum <= 0) {
                    return rejectedResult(call, formatTypedRepairRejection({
                        tool: 'trade_math',
                        errorCode: 'invalid_price',
                        field: !Number.isFinite(entryNum) || entryNum <= 0 ? 'entry' : 'stop_loss',
                        expectedConstraint: 'entry and stop_loss must be positive finite numbers',
                        repairHint: 'Pass positive finite numeric prices for entry and stop_loss and retry once.',
                        autoRepairRemaining: 1,
                        message: 'trade_math rejected: entry and stop_loss must be positive finite prices.',
                    }));
                }
                const rawTps = Array.isArray(tmArgs.take_profits) ? tmArgs.take_profits.map((t: unknown) => Number(t)) : [];
                // A non-positive or non-finite target REFUSES the call — it
                // used to be silently filtered, hiding a malformed plan from
                // the trader while the rest of the read looked clean.
                if (rawTps.length === 0 || rawTps.some((t: number) => !Number.isFinite(t) || t <= 0)) {
                    return rejectedResult(call, formatTypedRepairRejection({
                        tool: 'trade_math',
                        errorCode: 'invalid_take_profits',
                        field: 'take_profits',
                        expectedConstraint: 'take_profits must be a non-empty array of positive finite prices',
                        repairHint: 'Pass at least one positive finite price in take_profits and retry once.',
                        autoRepairRemaining: 1,
                        message: 'trade_math rejected: every take_profit must be a positive finite price.',
                    }));
                }
                const tps = rawTps;
                const invertedLong = dirWord === 'Long' && (stopNum >= entryNum || tps.some(tp => tp <= entryNum));
                const invertedShort = dirWord === 'Short' && (stopNum <= entryNum || tps.some(tp => tp >= entryNum));
                if (invertedLong || invertedShort) {
                    return rejectedResult(call, formatTypedRepairRejection({
                        tool: 'trade_math',
                        errorCode: 'inverted_bracket',
                        field: 'stop_loss/take_profits',
                        expectedConstraint: dirWord === 'Long'
                            ? 'For Long, stop_loss < entry < every take_profit'
                            : 'For Short, every take_profit < entry < stop_loss',
                        repairHint: dirWord === 'Long'
                            ? `Fix bracket so stop_loss (${stopNum}) < entry (${entryNum}) < take_profits (${tps.join(',')}) and retry once.`
                            : `Fix bracket so take_profits (${tps.join(',')}) < entry (${entryNum}) < stop_loss (${stopNum}) and retry once.`,
                        autoRepairRemaining: 1,
                        message: `trade_math rejected: inverted ${dirWord} bracket (entry=${entryNum}, stop_loss=${stopNum}, take_profits=[${tps.join(',')}]).`,
                    }));
                }
                const tpWeights = Array.isArray(tmArgs.tp_weights)
                    ? tmArgs.tp_weights.map((w: unknown) => Number(w)).filter((w: number) => Number.isFinite(w) && w > 0)
                    : undefined;
                const explicitTf = asString(tmArgs.interval);
                const resolvedTf = explicitTf || context.chartInterval || '15m';
                const holdRaw = Number(tmArgs.expected_hold_hours);
                const expectedHoldHours = Number.isFinite(holdRaw) && holdRaw > 0 ? holdRaw : undefined;
                // Sizing: a call's own numbers win; otherwise the trader's
                // Settings (equity, risk %, leverage) — their number, never an
                // invented one. No equity in either place → sizing stays
                // unavailable, as the core says.
                const { getHarnessSettings } = await import('../../../utils/harnessSettings');
                const hs = getHarnessSettings();
                const argNum = (v: unknown): number | undefined => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : undefined);
                const equityArg = argNum(tmArgs.equity_usd);
                const equityUsd = equityArg ?? (hs.equityUsd > 0 ? hs.equityUsd : undefined);
                const fromSettings = equityArg === undefined && equityUsd !== undefined;
                content = await (await importMarketTools()).runTradeMathTool(
                    asSymbol(tmArgs.symbol, fallback),
                    dirWord,
                    entryNum,
                    stopNum,
                    tps,
                    {
                        tf: resolvedTf,
                        tpWeights: tpWeights && tpWeights.length > 0 ? tpWeights : undefined,
                        equityUsd,
                        riskPercent: argNum(tmArgs.risk_percent) ?? (fromSettings ? hs.riskPercent : undefined),
                        leverage: argNum(tmArgs.leverage) ?? (fromSettings ? hs.defaultLeverage : undefined),
                        expectedHoldHours,
                        ...(fromSettings ? { sizingNote: `sizing from the trader's Settings: equity ${hs.equityUsd} USD, risk ${hs.riskPercent}%, leverage ${hs.defaultLeverage}x` } : {}),
                    },
                );
                break;
            }
            case 'swing_structure':
            case 'liquidity':
            case 'imbalances':
            case 'sr_zones':
            case 'wyckoff_events':
                content = await (await importMarketTools()).runStructureTool(
                    call.name,
                    asSymbol(call.arguments.symbol, fallback),
                    (['5m', '15m', '1h', '4h'].includes(String(call.arguments.interval)) ? String(call.arguments.interval) : '1h'),
                );
                break;
            case 'derivatives_state':
                content = await (await importMarketTools()).runDerivativesStateTool(asSymbol(call.arguments.symbol, fallback));
                break;
            case 'btc_relative':
                content = await (await importMarketTools()).runBtcRelativeTool(
                    asSymbol(call.arguments.symbol, fallback),
                    Math.min(100, Math.max(10, Number(call.arguments.window) || 30)),
                );
                break;
            case 'scan_playbooks':
                content = await (await importMarketTools()).runPlaybooksTool(
                    asSymbol(call.arguments.symbol, fallback),
                    (['15m', '1h', '4h'].includes(String(call.arguments.interval)) ? String(call.arguments.interval) : '1h'),
                );
                break;
            case 'setup_replay': {
                const tfArg = asString(call.arguments.interval) || context.chartInterval || '1h';
                const dirRaw = asString(call.arguments.direction);
                const dirArg = dirRaw === 'Long' || dirRaw === 'Short' || dirRaw === 'both' ? dirRaw : 'both';
                const res = await (await importMarketTools()).runSetupReplayTool(
                    asSymbol(call.arguments.symbol, fallback),
                    KLINE_INTERVALS_5M_TO_1D.includes(tfArg as never) ? tfArg : '1h',
                    {
                        setup: asString(call.arguments.setup),
                        direction: dirArg,
                        ...(typeof call.arguments.lookbackBars === 'number' ? { lookbackBars: call.arguments.lookbackBars } : {}),
                        ...(typeof call.arguments.stopAtrMult === 'number' ? { stopAtrMult: call.arguments.stopAtrMult } : {}),
                        ...(typeof call.arguments.targetR === 'number' ? { targetR: call.arguments.targetR } : {}),
                        ...(typeof call.arguments.maxHoldBars === 'number' ? { maxHoldBars: call.arguments.maxHoldBars } : {}),
                    },
                );
                if (!res.ok) {
                    return { toolCallId: call.id, name: call.name, ok: false, content: res.content, ...resolvedSymbolField(call, fallback) };
                }
                content = res.content;
                break;
            }
            case 'divergences': {
                const tfArg = asString(call.arguments.interval) || context.chartInterval || '1h';
                const inds = Array.isArray(call.arguments.indicators)
                    ? call.arguments.indicators.filter((x): x is 'rsi' | 'macd' | 'cvd' => x === 'rsi' || x === 'macd' || x === 'cvd')
                    : undefined;
                content = await (await importMarketTools()).runDivergencesTool(
                    asSymbol(call.arguments.symbol, fallback),
                    KLINE_INTERVALS_5M_TO_1D.includes(tfArg as never) ? tfArg : '1h',
                    {
                        ...(typeof call.arguments.pivotLeft === 'number' ? { pivotLeft: call.arguments.pivotLeft } : {}),
                        ...(typeof call.arguments.pivotRight === 'number' ? { pivotRight: call.arguments.pivotRight } : {}),
                        ...(inds && inds.length > 0 ? { indicators: inds } : {}),
                    },
                );
                break;
            }
            case 'spot_vs_perp': {
                const tfArg = asString(call.arguments.interval) || context.chartInterval || '15m';
                const limitArg = typeof call.arguments.limit === 'number' ? call.arguments.limit : 60;
                content = await (await importMarketTools()).runSpotVsPerpTool(
                    asSymbol(call.arguments.symbol, fallback),
                    KLINE_INTERVALS_5M_TO_1D.includes(tfArg as never) ? tfArg : '15m',
                    limitArg,
                );
                break;
            }
            case 'scout_market': {
                const { formatScoutToolPayload, runMarketScout } = await import('../../trade/scoutMarket');
                const syms = Array.isArray(call.arguments.symbols)
                    ? call.arguments.symbols.filter((x): x is string => typeof x === 'string')
                    : undefined;
                const tfs = Array.isArray(call.arguments.intervals)
                    ? call.arguments.intervals.filter((x): x is string => typeof x === 'string' && KLINE_INTERVALS_5M_TO_1D.includes(x as never))
                    : undefined;
                const focusArg = asString(call.arguments.focus) || undefined;
                const res = await runMarketScout({
                    ...(syms && syms.length > 0 ? { symbols: syms } : {}),
                    ...(tfs && tfs.length > 0 ? { intervals: tfs } : {}),
                    ...(focusArg ? { focus: focusArg } : {}),
                });
                content = formatScoutToolPayload(res);
                break;
            }
            case 'signal_track_record': {
                const { signalTrackRecord } = await import('../../signals/signalService');
                const harness = asString(call.arguments.harness).trim() || undefined;
                const coin = asString(call.arguments.coin).trim().toUpperCase() || undefined;
                const records = signalTrackRecord({ harness, coin });
                content = JSON.stringify(records.length === 0
                    ? { records: [], note: `No signals on the ledger${harness ? ` for ${harness}` : ''}${coin ? ` on ${coin}` : ''} yet — every harness is unproven until its calls resolve.` }
                    : {
                        records: records.map(r => ({
                            harness: r.harness,
                            emitted: r.emitted,
                            fills: r.scorecard.fills,
                            verdict: r.scorecard.thin ? 'unproven (thin sample)' : 'graded',
                            hitRate: r.scorecard.hitRate,
                            baseRate: r.scorecard.baseRate,
                            lift: r.scorecard.lift,
                            expectancyR: r.scorecard.expectancyR,
                            conviction: r.calibration,
                        })),
                    });
                break;
            }
            case 'setup_base_rate':
            case 'risk_state':
            case 'meta_label':
            case 'playbook_attribution': {
                // Lazy: the journal readers bundle the cluster-stats and
                // accuracy modules; keep them out of the entry graph too.
                const jt = await import('.././journalTools');
                if (call.name === 'setup_base_rate') {
                    const wantCoin = asString(call.arguments.coin) || undefined;
                    const wantDir = String(call.arguments.direction) === 'Long' ? 'Long'
                        : String(call.arguments.direction) === 'Short' ? 'Short' : undefined;
                    const wantFamily = asString(call.arguments.family) || undefined;
                    const wantRegime = asString(call.arguments.regime) || undefined;
                    const wantPlaybook = asString(call.arguments.playbook) || undefined;
                    // Wave C: only use the resolved signal ledger for N_eff and
                    // significance when it matches the requested filter AND covers
                    // at least as many fills as the matched journal rows; otherwise
                    // runSetupBaseRateTool reads the matched journal rows directly.
                    let signalWindows: Array<{ emittedAt: number; resolvedAt: number }> | undefined;
                    let entryReturns: number[] | undefined;
                    try {
                        const [{ readSignals }, scs] = await Promise.all([
                            import('../../signals/signalLedger'),
                            import('../../learning/setupClusterStats'),
                        ]);
                        const journalMatchedCount = wantFamily || wantPlaybook
                            ? -1
                            : scs.clusterRows(context.trades ?? [], { coin: wantCoin, direction: wantDir }).filter(t => {
                                if (!wantRegime) return true;
                                const rec = scs.regimeIdOf(t);
                                return rec !== null && scs.regimeIdMatches(rec, jt.normaliseRegimeQuery(wantRegime));
                            }).length;
                        const normRegime = wantRegime ? jt.normaliseRegimeQuery(wantRegime) : undefined;
                        const settled = readSignals().filter(r => {
                            if (!r.resolution || r.resolution.status === 'never_triggered' || !Number.isFinite(r.resolution.outcomeR)) return false;
                            if (wantCoin && baseOf(r.signal.coin) !== baseOf(wantCoin)) return false;
                            if (wantDir && r.signal.direction !== wantDir.toLowerCase()) return false;
                            if (normRegime) {
                                const sigRegime = r.signal.marketRegime?.trim().toLowerCase();
                                if (!sigRegime || !scs.regimeIdMatches(sigRegime, normRegime)) return false;
                            }
                            return true;
                        });
                        if (settled.length > 0 && journalMatchedCount >= 0 && settled.length >= journalMatchedCount) {
                            signalWindows = settled.map(r => ({ emittedAt: r.signal.emittedAt, resolvedAt: r.resolution!.at }));
                            entryReturns = settled.map(r => r.resolution!.outcomeR);
                        }
                    } catch { /* ledger unavailable → fall back to matched journal rows */ }
                    content = jt.runSetupBaseRateTool(context.trades ?? [], {
                        coin: wantCoin,
                        direction: wantDir,
                        family: wantFamily,
                        regime: wantRegime,
                        playbook: wantPlaybook,
                        signalWindows,
                        entryReturns,
                    });
                } else if (call.name === 'risk_state') {
                    const [{ getPaperAccount }, { paperEquity }] = await Promise.all([
                        import('../../paper/PaperBrokerService'),
                        import('../../paper/paperCore'),
                    ]);
                    const paperAcct = await getPaperAccount().catch(() => null);
                    const paperEq = paperAcct ? paperEquity(paperAcct, {}) : undefined;
                    content = jt.runRiskStateTool(context.trades ?? [], Date.now(), {
                        paperPositions: paperAcct?.positions ?? [],
                        paperEquityUsd: paperEq,
                        preTradeHooks: getHarnessSettings().preTradeHooks,
                    });
                } else if (call.name === 'playbook_attribution') {
                    content = jt.runPlaybookAttributionTool(context.trades ?? []);
                } else {
                    // meta_label needs the coin's 1h tape for the regime read.
                    const sym = asSymbol(call.arguments.coin ?? call.arguments.symbol, fallback);
                    const candles = await (await importMarketTools()).fetchRecentForTools(sym, '1h', 120).catch(() => [] as Kline[]);
                    const tps = Array.isArray(call.arguments.take_profits)
                        ? call.arguments.take_profits.map((t: unknown) => Number(t)).filter((t: number) => Number.isFinite(t))
                        : [];
                    content = await jt.runMetaLabelTool(context.trades ?? [], {
                        coin: asString(call.arguments.coin) || baseOf(sym),
                        direction: String(call.arguments.direction) === 'Short' ? 'Short' : 'Long',
                        entry: Number(call.arguments.entry),
                        stop: Number(call.arguments.stop_loss),
                        takeProfits: tps,
                        regimeApplies: typeof call.arguments.regime_applies === 'boolean' ? call.arguments.regime_applies : undefined,
                    }, candles);
                }
                break;
            }
            case 'get_all_timeframes': {
                content = await runAllTimeframes(
                    asSymbol(call.arguments.symbol, fallback),
                    liveMarkForSymbolOf(context, asSymbol(call.arguments.symbol, fallback)),
                    { includeCandles: call.arguments.include_candles === true },
                );
                break;
            }
            case 'read_tool_output': {
                const args = call.arguments ?? {};
                const offset = Number(args.offset);
                // Clamp the page to what this tool can actually deliver. A
                // caller may ask for 8000 (the advertised maximum) against a
                // 2400-char budget, and then the body gets clipped while the
                // page itself reports no remainder — which told the seat
                // "nothing further to read" about content the budget had just
                // withheld. Better to hand back a smaller honest page and point
                // at the rest.
                const limit = Math.min(
                    Number.isFinite(Number(args.limit)) ? Number(args.limit) : READ_PAGE_CHARS,
                    READ_PAGE_CHARS,
                );
                const page = readToolArtifact(
                    String(args.id ?? ''),
                    Number.isFinite(offset) ? offset : 0,
                    limit,
                    Date.now(),
                    context.artifactOwner,
                );
                // Always ok:true-shaped text: a miss is DATA_UNAVAILABLE, the
                // one sentinel vocabulary this file already teaches seats to
                // read as "unknown", not as "the desk broke".
                //
                // The continuation pointer is NOT part of `content`. It was
                // baked in before budgeting, and this tool has no TOOL_BUDGETS
                // entry, so any page over a 2400-char cap lost the one
                // line telling the seat how to fetch the rest — it was paid for
                // and left with "first N of M" and no offset. `limit` is
                // advertised up to 8000, so that was the normal case, not the
                // edge one.
                if (page.ok) {
                    content = page.content;
                    pagingTail = '\n' + (page.nextOffset === null
                        ? `[end of stored result ${page.artifact.id} — ${page.artifact.totalChars} chars, nothing further to read]`
                        : `[next offset ${page.nextOffset} of ${page.artifact.totalChars} — call read_tool_output with offset=${page.nextOffset} for the rest]`);
                } else {
                    content = page.content;
                }
                break;
            }
            case 'get_session_context':
                content = runSession();
                break;
            case 'get_price_snapshot': {
                const rawIvl = asString(call.arguments.interval, '1h');
                const normalizedIvl = normalizePriceSnapshotInterval(rawIvl);
                if (!normalizedIvl) {
                    return rejectedResult(
                        call,
                        `get_price_snapshot rejected: unsupported interval "${rawIvl}". Supported intervals: ${PRICE_SNAPSHOT_INTERVALS.join(', ')}.`,
                    );
                }
                content = await runPriceSnapshot(
                    asSymbol(call.arguments.symbol, fallback),
                    normalizedIvl,
                );
                break;
            }
            case 'get_indicators': {
                const raw = (call.arguments as { studies?: unknown })?.studies;
                const studies = Array.isArray(raw) ? raw.filter((s): s is string => typeof s === 'string') : [];
                content = await runIndicators(
                    asSymbol(call.arguments.symbol, fallback),
                    asString(call.arguments.interval, '1h'),
                    studies,
                );
                break;
            }
            case 'recall':
                content = handleRecallTool(
                    { topic: asString(call.arguments.topic) },
                    context.trades,
                );
                break;
            case 'recall_chat': case 'memory_search_sessions': {
                // Search past analysis sessions (stored conversations).
                const { searchChatHistory, formatChatHitsDigest } = await import('../../infrastructure/sessionSearch');
                const query = asString(call.arguments.query);
                if (!query) {
                    content = JSON.stringify({ error: 'query is required' });
                    break;
                }
                const limitRaw = Number(call.arguments.limit);
                const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(30, limitRaw)) : undefined;
                const sinceMs = Date.parse(asString(call.arguments.since));
                const untilMs = Date.parse(asString(call.arguments.until));
                const hits = await searchChatHistory(query, undefined, limit, {
                    ...(Number.isFinite(sinceMs) ? { sinceMs } : {}),
                    ...(Number.isFinite(untilMs) ? { untilMs } : {}),
                });
                content = formatChatHitsDigest(hits);
                break;
            }
            case 'scan_setups': {
                // The strategy-book scanner: live candles → the setup detectors
                // distilled from Pdf's Strategies, cross-referenced against the
                // skill library so the model can cite the matching playbooks.
                const sym = asSymbol(call.arguments.symbol, fallback);
                const ivl = asString(call.arguments.interval) || context.chartInterval || '15m';
                const { fetchKlinesTagged, spotMirrorSourceNote } = await import('.././KlineService');
                const tagged = await fetchKlinesTagged(sym, ivl, 60);
                const klines = tagged.candles;
                if (klines.length < 25) {
                    content = dataUnavailable('scan_setups', `not enough candles returned for ${sym} ${ivl}`, 'The source failed; do not infer an empty tape');
                    break;
                }
                const scanSourceNote = spotMirrorSourceNote(tagged.source);
                const { scanSetups } = await import('../../trade/setupScan');
                const setups = scanSetups(klines.map(k => ({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume })));
                let skillIndex: Array<{ slug: string; description?: string; enabled: boolean }> = [];
                try {
                    const { listSkillFiles } = await import('../../learning/SkillFileService');
                    const { skillFormatIssues } = await import('../../../utils/skillFrontmatter');
                    skillIndex = listSkillFiles()
                        .filter(s => s.file.enabled)
                        // The same gate as the catalogue and recall: this line is
                        // a pointer the model follows with `skill_view`, so it
                        // must not point at a note.
                        .filter(s => skillFormatIssues(s.file.content).length === 0)
                        .map(s => ({ slug: s.slug, description: s.description, enabled: true }));
                } catch { /* skill cross-ref is best-effort */ }
                if (setups.length === 0) {
                    content = `SETUP SCAN ${sym} ${ivl} — nothing live in the last 5 bars. No breakout, pin, inside-bar resolution, gap, divergence, band play, pullback or failed break is currently triggered. Do not invent a setup.`;
                    break;
                }
                content = [
                    `SETUP SCAN ${sym} ${ivl} — ${setups.length} live setup${setups.length === 1 ? '' : 's'} (trigger within the last 5 bars):`,
                    ...(scanSourceNote ? [scanSourceNote] : []),
                    ...setups.map(s => {
                        const kw = s.keywords.map(k => k.toLowerCase());
                        const matched = skillIndex.filter(sk => {
                            const hay = `${sk.slug} ${sk.description ?? ''}`.toLowerCase();
                            return kw.some(k => hay.includes(k));
                        }).slice(0, 3);
                        return `- ${s.title} [${s.side.toUpperCase()}] (${s.barsAgo === 0 ? 'current bar' : `${s.barsAgo} bars ago`}) — ${s.evidence.join('; ')}${matched.length > 0 ? ` | skills: ${matched.map(m => m.slug).join(', ')}` : ''}`;
                    }),
                    'Treat these as CODE-detected conditions with evidence, not advice — confirm against the packet and levels before acting.',
                ].join('\n');
                break;
            }
            case 'scan_confluence': {
                // The composite watchlist scanner (Hermes-style batch RPC):
                // up to 8 symbols x 3 timeframes in ONE call, at most 4
                // fetches in flight (exchange 429s are the enemy of a scan),
                // ranked by multi-TF agreement then setups. Raw per-pair
                // detail rides in the content; the budget spill pages it to
                // the artifact store when the model needs it again.
                const { normalizeScanInput, scanPairs, mapPool, rankConfluenceRows, buildConfluenceSummary } = await import('.././confluenceScanCore');
                const norm = normalizeScanInput(call.arguments.symbols, call.arguments.timeframes, context.chartInterval ?? null);
                if (norm.error) {
                    content = `scan_confluence rejected: ${norm.error}`;
                    break;
                }
                const { fetchKlinesTagged } = await import('.././KlineService');
                const { scanSetups } = await import('../../trade/setupScan');
                const { trendBias } = await import('../../trade/regime');
                const pairs = scanPairs(norm.symbols, norm.timeframes);
                const pairRows = await mapPool(pairs, 4, async ({ symbol, tf }) => {
                    try {
                        const tagged = await fetchKlinesTagged(symbol, tf, 60);
                        const klines = tagged.candles;
                        if (klines.length < 25) {
                            return { symbol, tf, ok: false, bias: null, setups: [], error: `not enough candles for ${symbol} ${tf}` };
                        }
                        const bias = trendBias(klines.map(k => k.close));
                        const setups = scanSetups(klines.map(k => ({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume })))
                            .slice(0, 3)
                            .map(s => ({ title: s.title, side: s.side as 'long' | 'short' }));
                        return { symbol, tf, ok: true, bias, setups };
                    } catch (e) {
                        return { symbol, tf, ok: false, bias: null, setups: [], error: `${symbol} ${tf}: ${e instanceof Error ? e.message : String(e)}` };
                    }
                });
                const rows = rankConfluenceRows(pairRows);
                content = buildConfluenceSummary(rows);
                break;
            }
            case 'project_future_price': {
                // Deterministic ATR cone over the next N bars — pure math on
                // the same futures klines the chart paints, no model call.
                const sym = asSymbol(call.arguments.symbol, fallback);
                const ivl = asString(call.arguments.interval) || context.chartInterval || '15m';
                const rawH = Number(call.arguments.horizon_bars);
                const horizon = Math.min(Math.max(Number.isFinite(rawH) ? Math.round(rawH) : 24, 1), 96);
                const { fetchKlinesTagged, spotMirrorSourceNote } = await import('.././KlineService');
                const tagged = await fetchKlinesTagged(sym, ivl, 300);
                const klines = tagged.candles;
                if (klines.length === 0) {
                    content = dataUnavailable('project_future_price', `not enough candles returned for ${sym} ${ivl}`, 'The source failed; do not infer a flat market');
                    break;
                }
                const { projectPrices, projectionToMarkdown } = await import('../../trade/priceProjection');
                try {
                    const projectionNote = spotMirrorSourceNote(tagged.source);
                    content = projectionToMarkdown(sym, ivl, projectPrices(
                        klines.map(k => ({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close })),
                        horizon,
                    ));
                    if (projectionNote) content = `${projectionNote}\n\n${content}`;
                } catch (err) {
                    content = dataUnavailable('project_future_price', `${err instanceof Error ? err.message : String(err)}`, 'The source failed; do not invent paths');
                }
                break;
            }
            case 'run_screener': {
                // Market-wide discovery: grade the top-volume universe with
                // the app's own indicators + setup detectors + the trader's
                // journal. Heavy (N kline fetches) — capped at 30 coins and
                // served from the tool cache on repeats.
                const rawTop = Number(call.arguments.top);
                const top = Math.min(Math.max(Number.isFinite(rawTop) ? rawTop : 15, 5), 30);
                const setupsOnly = call.arguments.setupsOnly === true;
                const sort = asString(call.arguments.sort) || 'volume';
                const { runScreenerWithStatus, screenerToMarkdown } = await import('../../trade/screener');
                const scan = await runScreenerWithStatus({ limit: top, trades: context.trades || [], signal: context.signal });
                if (scan.universeFailed) {
                    // Feed unreachable ≠ "nothing matches". The human panel and
                    // the model digest both say UNKNOWN; the receipt must not
                    // let an empty scan read as a genuine no-setups result.
                    content = 'SCREENER: the futures ticker feed was unreachable — 0 coins scanned. This is UNKNOWN, not "no setups match". Say so; optionally retry once.';
                    break;
                }
                let rows = scan.rows;
                if (setupsOnly) rows = rows.filter(r => r.setups.length > 0);
                if (sort === 'movers') rows = [...rows].sort((a, b) => Math.abs(b.change24h) - Math.abs(a.change24h));
                else if (sort === 'setups') rows = [...rows].sort((a, b) => b.setups.length - a.setups.length);
                content = screenerToMarkdown(rows);
                break;
            }
            case 'find_best_setups': {
                // The SHORTLIST over a healthy scan: same screener, one shared
                // confluence score (the human panel's "Best setups" sort uses
                // it too). A blind feed is UNKNOWN, never "no setups".
                const rawTop = Number(call.arguments.top);
                // 40 is the default on purpose: every coin costs one kline
                // read, and a desk call has a 20s deadline. The trader can
                // still ask for a 100-coin sweep explicitly.
                const top = Math.min(Math.max(Number.isFinite(rawTop) ? Math.round(rawTop) : 40, 10), 100);
                const rawLimit = Number(call.arguments.limit);
                const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.round(rawLimit) : 8, 1), 20);
                const rawMin = Number(call.arguments.minScore);
                const minScore = Math.min(Math.max(Number.isFinite(rawMin) ? Math.round(rawMin) : 3, 0), 30);
                const sideArg = asString(call.arguments.direction, 'any').toLowerCase();
                const side: 'any' | 'long' | 'short' = sideArg === 'long' || sideArg === 'short' ? sideArg : 'any';
                const interval = '15m';
                const { runScreenerWithStatus } = await import('../../trade/screener');
                const { rankBestSetups, bestSetupsToMarkdown } = await import('../../trade/bestSetups');
                const scan = await runScreenerWithStatus({
                    limit: top, interval, trades: context.trades || [], signal: context.signal,
                });
                if (scan.universeFailed) {
                    content = dataUnavailable('find_best_setups',
                        'the futures ticker feed was unreachable — 0 coins scanned; UNKNOWN, not "no setups"',
                        'Say the screen is blind and name no candidate; optionally retry once');
                    break;
                }
                content = bestSetupsToMarkdown(
                    rankBestSetups(scan.rows, { limit, minScore, direction: side }),
                    { top, interval, minScore },
                );
                // The scanner's own graded record (the scheduled candidate log):
                // whether a higher score has actually bought a better move, so
                // the seat weighs the number by evidence instead of by its size.
                try {
                    const { readCandidates, candidateScorecard, candidateScorecardLine } = await import('../../signals/candidateLog');
                    const rows = readCandidates();
                    if (rows.length > 0) content = `${content}\n\n${candidateScorecardLine(candidateScorecard(rows))}`;
                } catch { /* the record is context; a read failure leaves the ranking as is */ }
                break;
            }
            case 'correct_trade_outcome':
            case 'update_trade':
            case 'close_trade':
            case 'run_review':
            case 'propose_risk_change':
            case 'propose_ai_setting_change':
            case 'propose_strategy_activation':
            case 'propose_session_plan':
            case 'propose_rule_change':
            case 'refresh_journal_review': {
                const out = await runJournalTool(call, context, fallback);
                if ('toolCallId' in out) return out;
                content = out.content;
                if (out.pagingTail) pagingTail = out.pagingTail;
                break;
            }
            case 'set_chart_timeframe': {
                // A UI WRITE, like switch_chart_symbol: the session row is the
                // one place the chart, the dock and the Agents composer read
                // their interval from, and TradeView already mirrors it back
                // onto the canvas (a session interval that differs from the
                // rendered one re-renders). So this writes the row and the
                // chart follows — no second channel, no imperative call into
                // a component.
                const raw = asString(call.arguments.interval).trim();
                if (!raw) return rejectedResult(call, 'set_chart_timeframe rejected: interval is required, e.g. 15m.');
                const known = CHART_INTERVALS as readonly string[];
                if (!known.includes(raw)) {
                    return rejectedResult(call, `set_chart_timeframe rejected: "${raw}" is not a timeframe this chart draws. Choose one of: ${known.join(', ')}.`);
                }
                const { getActiveSession, mutate } = await import('../../trade/chatStore');
                const session = getActiveSession();
                if (!session) {
                    return rejectedResult(call, 'set_chart_timeframe rejected: no active chat session carries the chart.');
                }
                const before = asString(session.interval) || '15m';
                if (before === raw) {
                    content = `CHART TIMEFRAME ALREADY ${raw}. Nothing changed. The chart is on ${raw} now; no order was placed and no journal row was written.`;
                    break;
                }
                mutate(session.id, s => ({ ...s, interval: raw }));
                content = [
                    `CHART TIMEFRAME: ${before} -> ${raw}.`,
                    `The chart redraws at ${raw} and the trader sees it. Your own reads follow the chart — pass interval=${raw} when a market tool takes one, and say the frame you are reading on.`,
                    'No order was placed, no journal row was written and no analysis was run.',
                ].join(' ');
                break;
            }
            case 'toggle_chart_study': {
                // The same visibility the trader's own menu writes. The chart
                // SUBSCRIBES to this store, so the repaint is not this branch's
                // job: writing the row is the whole action, and the settings
                // module's own doc is the reason the numbers cannot drift —
                // visibility only, series still come from chartIndicators.
                const id = asString(call.arguments.id).trim();
                const enabled = call.arguments.enabled;
                const { CHART_INDICATOR_IDS: ids, CHART_INDICATOR_LABELS: labels, readChartIndicatorSettings: read, writeChartIndicatorSettings: write } =
                    await import('../../trade/chartIndicatorSettings');
                const knownIds = ids as readonly string[];
                if (!knownIds.includes(id)) {
                    return rejectedResult(call, `toggle_chart_study rejected: "${id}" is not a study this chart can draw. Choose one of: ${knownIds.join(', ')}.`);
                }
                if (typeof enabled !== 'boolean') {
                    return rejectedResult(call, 'toggle_chart_study rejected: enabled must be true or false.');
                }
                const { getActiveUsername } = await import('../../../utils/activeUser');
                const user = getActiveUsername() || 'default';
                const current = read(user);
                if (current.visible[id as keyof typeof current.visible] === enabled) {
                    const state = enabled ? 'already on' : 'already off';
                    content = `${labels[id as keyof typeof labels]} is ${state}. Nothing changed.`;
                    break;
                }
                const next = { visible: { ...current.visible, [id]: enabled } };
                write(user, next);
                content = [
                    `${labels[id as keyof typeof labels]} ${enabled ? 'ON' : 'OFF'} on the chart.`,
                    enabled
                        ? 'Its series compute from the shared series module, so the line and the values you read are the same numbers. Read it with get_chart_studies when you need them.'
                        : 'Its series are cleared, so a later on starts a fresh read rather than reviving a stale value. This changed what is DRAWN, not any price.',
                    'No order was placed and no journal row was written.',
                ].join(' ');
                break;
            }
            case 'switch_chart_symbol': {
                // A UI WRITE, not a lookup. The one store writer keeps the
                // chart, the dock, the Agents composer and the shell label
                // on the same coin (services/trade/chatStore.ts).
                const raw = asString(call.arguments.symbol);
                if (!raw) {
                    return rejectedResult(call, 'switch_chart_symbol rejected: symbol is required, e.g. ETHUSDT.');
                }
                const next = normalizeSymbol(raw);
                if (!/^[A-Z0-9]{2,20}USDT$/.test(next)) {
                    return rejectedResult(call, `switch_chart_symbol rejected: "${raw}" is not a USDT perpetual symbol. This desk charts USDT perps only; call run_screener for the live universe.`);
                }
                // A dead ticker must not be mistaken for a live universe:
                // when the feed answers, an unknown coin is REFUSED; when it
                // is unreachable the switch still happens but the receipt
                // says the symbol was not verified. (Shared helper — 3s
                // budget, fails open; see verifySymbolAgainstUniverse.)
                let verification = 'NOT VERIFIED — the exchange universe feed did not answer';
                const universeVerdict = await verifySymbolAgainstUniverse(next);
                if (universeVerdict === 'unknown-symbol') {
                    return rejectedResult(call, `switch_chart_symbol rejected: ${next} is not a TRADING USDT perpetual in the live universe. Call run_screener or find_best_setups for real symbols.`);
                }
                if (universeVerdict === 'verified') verification = 'verified against the live USDT-perp universe';
                const { getActiveSession, setActiveSymbol } = await import('../../trade/chatStore');
                if (!getActiveSession()) {
                    return rejectedResult(call, 'switch_chart_symbol rejected: no active chat session carries the instrument.');
                }
                const before = setActiveSymbol(next) ?? fallback;
                content = [
                    `CHART SYMBOL SWITCHED: ${before} -> ${next} (${verification}).`,
                    'The Analyze chart, the Agents composer and the shell instrument label all read this shared session, so they now show the new coin.',
                    `This turn's DEFAULT symbol is still ${fallback}: pass symbol=${next} explicitly to every market tool you call from here.`,
                    'No order was placed, no journal row was written and no analysis was run. Call get_market_packet with that symbol before stating any price or level.',
                ].join(' ');
                break;
            }
            case 'run_monte_carlo':
            case 'get_setup_history_stats': {
                const out = await runSimulationTool(call, context, fallback);
                if ('toolCallId' in out) return out;
                content = out.content;
                if (out.pagingTail) pagingTail = out.pagingTail;
                break;
            }
            case 'decline_trade': {
                // A skip is a decision. Record it with its reason and the
                // levels that were rejected, so a later pass can ask whether
                // the harness skipped a winner.
                try {
                    const { recordDecline } = await import('../../trade/declineLog');
                    // The situation the skip was made in — the keys the case
                    // book matches on when this skip is graded and recalled.
                    const declineSymbol = String(call.arguments.symbol || context.defaultSymbol || fallback);
                    let declineRegime: string | undefined;
                    try {
                        const sameCoin = !context.defaultSymbol
                            || declineSymbol.toUpperCase() === String(context.defaultSymbol).toUpperCase();
                        const closes = sameCoin ? (context.getChartSnapshot?.()?.evalCandles ?? []).map(c => c.close) : [];
                        if (closes.length >= 30) declineRegime = (await import('../../trade/regime')).trendBias(closes);
                    } catch { /* an unread regime stays unset, never guessed */ }
                    const { classifyUtcSession } = await import('../../learning/executionAutopsyCore');
                    const declineSkill = context.skillSlugsRead && context.skillSlugsRead.length > 0
                        ? context.skillSlugsRead[context.skillSlugsRead.length - 1]
                        : undefined;
                    const record = recordDecline({
                        symbol: declineSymbol,
                        direction: call.arguments.direction,
                        reason: call.arguments.reason,
                        entry: call.arguments.entry,
                        stopLoss: call.arguments.stopLoss,
                        takeProfits: call.arguments.takeProfits,
                        invalidation: call.arguments.invalidation,
                        ...(declineRegime ? { regime: declineRegime } : {}),
                        session: classifyUtcSession(Date.now()),
                        ...(declineSkill ? { skillSlug: declineSkill } : {}),
                        source: 'desk',
                    });
                    if (!record) {
                        return rejectedResult(call, 'decline_trade rejected: a symbol and a reason are required, and the record must reach storage.');
                    }
                    content = JSON.stringify({
                        recorded: true,
                        id: record.id,
                        symbol: record.symbol,
                        direction: record.direction,
                        note: 'HOLD recorded. Nothing was presented and no journal row exists. In 12h the tape grades this skip — whether taking it would have worked — and it joins your record.',
                    });
                } catch (err) {
                    return rejectedResult(call, `decline_trade rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'get_trade_log': {
                const wantsRecords = call.arguments.records === true;
                const rawLimit = Number(call.arguments.limit);
                // Full records are ~6x a one-line row, so their ceiling is lower;
                // the per-tool budget plus the spill/serve path cover the rest.
                const ceiling = wantsRecords ? 20 : 50;
                const defaultLimit = wantsRecords ? 5 : RECENT_TRADES_WINDOW;
                const limit = Number.isFinite(rawLimit)
                    ? Math.max(1, Math.min(ceiling, Math.floor(rawLimit)))
                    : defaultLimit;
                const filter = {
                    coin: asString(call.arguments.coin) || undefined,
                    outcome: asString(call.arguments.outcome) || undefined,
                    strategy: asString(call.arguments.strategy) || undefined,
                    since: asString(call.arguments.since) || undefined,
                };
                const simArg = asString(call.arguments.simulated).toLowerCase();
                const simMode: SimulationStatsMode = simArg === 'only' || simArg === 'simulated' || simArg === 'true' ? 'simulated' : simArg === 'all' ? 'all' : 'real';
                const allTrades = context.trades ?? [];
                const simulatedExcluded = simMode === 'real' ? countSimulatedTrades(allTrades) : 0;
                const scopedTrades = filterTradesBySimulationMode(allTrades, simMode);
                // `by: 'logged'` because the description above, and `since`, say
                // LOGGED. The tool used to read the decision clock, so a trade
                // written on the 27th from a call made on the 25th printed the
                // 25th and was invisible to `since: 2026-10-26` (the 2026-10-27 audit T-4).
                const rows = selectRecentTrades(scopedTrades, { ...filter, by: 'logged', limit });
                if (wantsRecords) {
                    // `records` is the review payload: everything a post-mortem or a
                    // training row needs, without the raw analysis blob. Notes are
                    // the ONE field that can be arbitrarily large, so they are cut
                    // and say so.
                    content = JSON.stringify({
                        ...filter,
                        limit,
                        returned: rows.length,
                        simulationMode: simMode,
                        simulatedExcluded,
                        records: rows.map(t => ({
                            id: t.id,
                            planId: t.planId ?? null,
                            loggedAt: t.timestamp ?? null,
                            decidedAt: t.decidedAt ?? null,
                            outcomeResolvedAt: t.outcomeResolvedAt ?? null,
                            symbol: t.analysis?.coinName ?? null,
                            direction: t.analysis?.direction ?? null,
                            outcome: t.outcome,
                            simulated: isSimulatedTrade(t),
                            fillAssumptions: t.fillAssumptions ?? t.analysis?.fillAssumptions ?? null,
                            entry: t.analysis?.entryPoints?.[0]?.price ?? null,
                            stopLoss: t.analysis?.stopLoss ?? null,
                            takeProfits: (t.analysis?.takeProfit ?? []).map(tp => tp.price),
                            leverage: t.leverage ?? null,
                            pnlAmount: t.pnlAmount ?? null,
                            pnlPercent: t.pnlPercent ?? null,
                            realizedR: t.realizedR ?? null,
                            costR: t.costR ?? null,
                            netR: t.netR ?? null,
                            maxAdverseExcursion: t.maxAdverseExcursion ?? null,
                            maxFavorableExcursion: t.maxFavorableExcursion ?? null,
                            resolutionRecord: t.resolutionRecord ?? null,
                            modelsUsed: t.modelsUsed ?? null,
                            strategy: t.analysis?.strategy ?? null,
                            confidence: t.analysis?.confidence ?? null,
                            tags: [
                                ...(t.mistakeTags ?? []),
                                ...(t.rootCauseClass ? [t.rootCauseClass] : []),
                            ],
                            notes: typeof t.postMortem === 'string' && t.postMortem.length > 600
                                ? `${t.postMortem.slice(0, 600)}… (${t.postMortem.length - 600} more chars)`
                                : (t.postMortem ?? null),
                        })),
                        ...(rows.length === 0
                            ? { note: 'No journal row matches that filter. That is not evidence of inactivity — only of no match.' }
                            : {}),
                    }, null, 2);
                    break;
                }
                const brief = buildRecentTradesBrief(rows);
                // simMode === 'simulated' already scoped `rows`; re-filtering
                // allTrades duplicates the pass and emits the same lines twice.
                const simRows = simMode === 'simulated'
                    ? rows
                    : selectRecentTrades(filterTradesBySimulationMode(allTrades, 'simulated'), { ...filter, by: 'logged', limit });
                const simBrief = simMode === 'simulated' ? brief : buildRecentTradesBrief(simRows);
                content = JSON.stringify({
                    ...filter,
                    limit,
                    returned: rows.length,
                    simulationMode: simMode,
                    simulatedExcluded,
                    tally: tallyLine(brief, `Last ${rows.length} logged trades`),
                    rows: brief.rows.map(r => r.line),
                    simulatedView: {
                        returned: simRows.length,
                        tally: tallyLine(simBrief, `Last ${simRows.length} simulated trades`),
                        rows: simBrief.rows.map(r => r.line),
                    },
                    ...(rows.length === 0
                        ? { note: 'No journal row matches that filter. That is not evidence of inactivity — only of no match.' }
                        : {}),
                }, null, 2);
                break;
            }
            case 'paper_account': {
                const markPrices: Record<string, number> = {};
                if (typeof context.defaultSymbol === 'string' && typeof context.liveMarkPrice === 'number'
                    && Number.isFinite(context.liveMarkPrice)) {
                    markPrices[context.defaultSymbol] = context.liveMarkPrice;
                }
                const view = await paperAccountSnapshot(undefined, markPrices, Date.now());
                content = JSON.stringify({ ok: true, kind: 'paper_account', ...view }, null, 2);
                break;
            }
            case 'paper_order': {
                const { args: a, coercions: poCoercions } = coerceToolArguments('paper_order', call.arguments ?? {});
                recordCoercionAudit('paper_order', poCoercions);
                const side: PaperSide | undefined = a.side === 'long' || a.side === 'short' ? a.side : undefined;
                const explicitSkillSlug = typeof a.skill_slug === 'string'
                    ? a.skill_slug.trim()
                    : typeof a.skillSlug === 'string'
                        ? a.skillSlug.trim()
                        : '';
                const latestViewed = context.skillSlugsRead && context.skillSlugsRead.length > 0
                    ? context.skillSlugsRead[context.skillSlugsRead.length - 1]
                    : '';
                const resolvedSkillSlug = explicitSkillSlug || latestViewed;
                const receipt = await submitPaperOrder({
                    action: a.action as PaperOrderAction,
                    ...(typeof a.symbol === 'string' ? { symbol: a.symbol } : {}),
                    ...(side ? { side } : {}),
                    ...(typeof a.risk_pct === 'number' ? { risk_pct: a.risk_pct } : {}),
                    ...(typeof a.notional_usd === 'number' ? { notional_usd: a.notional_usd } : {}),
                    ...(typeof a.leverage === 'number' ? { leverage: a.leverage } : {}),
                    ...(typeof a.entry_price === 'number' ? { entry_price: a.entry_price } : {}),
                    ...(typeof a.stop_loss === 'number' ? { stop_loss: a.stop_loss } : {}),
                    ...(Array.isArray(a.take_profits)
                        ? { take_profits: a.take_profits.filter((tp): tp is number => typeof tp === 'number') }
                        : {}),
                    ...(typeof a.position_id === 'string' ? { position_id: a.position_id } : {}),
                    ...(typeof a.order_id === 'string' ? { order_id: a.order_id } : {}),
                    ...(resolvedSkillSlug ? { skill_slug: resolvedSkillSlug } : {}),
                    ...(typeof a.thesis === 'string' ? { thesis: a.thesis } : {}),
                });
                // The authoritative account stays in the service store; the
                // seat receives only the receipt + a view, never the ledger.
                const toolReceipt = { ...receipt };
                delete toolReceipt.account;
                if (!receipt.ok && receipt.error !== 'paper_mode_disabled' && receipt.error !== 'quote_unavailable') {
                    const typed = JSON.parse(formatTypedRepairRejection({
                        tool: 'paper_order',
                        errorCode: receipt.error ?? 'order_rejected',
                        field: receipt.error === 'unknown_action' ? 'action'
                            : receipt.error === 'unknown_symbol' ? 'symbol'
                            : /stop|target|invert|plan_refused/i.test(`${receipt.error ?? ''} ${receipt.reason ?? ''}`) ? 'stop_loss/take_profits'
                            : /risk|leverage|heat|drawdown/i.test(`${receipt.error ?? ''} ${receipt.reason ?? ''}`) ? 'risk_pct/leverage'
                            : undefined,
                        expectedConstraint: receipt.reason ?? 'order must satisfy paper broker bracket and risk limits',
                        repairHint: 'Adjust the offending parameter to respect bracket geometry and configured risk/leverage caps, or report the refusal plainly.',
                        autoRepairRemaining: 1,
                        message: `paper_order rejected: ${receipt.reason ?? receipt.error ?? 'order refused'}`,
                    })) as Record<string, unknown>;
                    return rejectedResult(call, JSON.stringify({ ...toolReceipt, ...typed }, null, 2));
                }
                content = JSON.stringify(toolReceipt, null, 2);
                break;
            }
            default:
                content = `Unknown tool: ${call.name}. It is not a desk tool — the catalogue in your system prompt lists the names this seat may load; call load_tools to read a name's full schema before calling it.`;
                return { toolCallId: call.id, name: call.name, ok: false, content };
        }
        // Freshness stamps are appended AFTER the budget and are NOT cached.
        // The budget reserves exactly the stamp length (tailReserve), so a
        // full packet is truncated to leave room for them instead of slicing
        // them off — and the cache keeps the pre-stamp base, so hits
        // re-stamp with the CURRENT call's mark/candle (cacheTool below
        // stores `budgeted`, never `withTail`).
        const withTail = STAMPED_TOOLS.has(call.name);
        const tail = (withTail ? packetStamps(call, context) : '') + pagingTail;
        const budgeted = budgetToolContent(call.name, content, tail.length,
            spillReceiptAllowed(context.allowedTools), context.artifactOwner,
            // get_key_levels' publish fence is the whole point of the call: the
            // shaper sheds session_levels and the arrays before it ever drops
            // the block the model must copy.
            call.name === 'get_key_levels' ? ['keyLevelsBlock', 'publish'] : []);
        // A failure sentinel must not be cached — that would freeze an
        // outage into the TTL even after the source recovers. Only the
        // whitelisted network reads cache at all (see CACHEABLE_TOOLS).
        // Nor may a lookup whose deadline already passed write its late
        // answer: the seat was told it failed, so a cache hit would replay
        // data from a call the transcript says never returned.
        if (cacheable && !isDataUnavailable(budgeted) && !context.signal?.aborted) {
            // The kline-backed stamped tools ride the candle-aligned window:
            // their payload is a 5m→1d series, and the honest bound is the
            // time left before the shortest of those bars closes — not a
            // flat 30s that can serve a just-closed bar its pre-close OHLC.
            cacheTool(cacheKey, budgeted, STAMPED_TOOLS.has(call.name) ? klineBackedCacheTtlMs(Date.now()) : TOOL_CACHE_TTL_MS);
        }
        const contentOut = budgeted + tail;
        return { toolCallId: call.id, name: call.name, ok: true, content: contentOut, ...resolvedSymbolField(call, fallback) };
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            content: dataUnavailable(call.name, message),
            ...resolvedSymbolField(call, fallback),
        };
    }
}

export async function executeDeskTools(
    calls: DeskToolCall[],
    context: DeskToolContext = {},
): Promise<DeskToolResult[]> {
    // Cooperative sibling abort controller: inherits parent signal so a Stop
    // immediately cancels every in-flight lookup instead of waiting on timeouts.
    const batchController = new AbortController();
    const onParentAbort = (): void => batchController.abort();
    if (context.signal) {
        if (context.signal.aborted) batchController.abort();
        else context.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const batchContext: DeskToolContext = { ...context, signal: batchController.signal };

    const runOne = async (call: DeskToolCall): Promise<DeskToolResult> => {
        // One tool asks a HUMAN, and a human is not a 20-second lookup: the
        // question carries its own window and rides the turn's stop signal.
        const work = call.name === 'ask_user_input'
            ? executeDeskTool(call, batchContext)
            : withinToolDeadline(
                call,
                (signal) => executeDeskTool(call, { ...batchContext, signal }),
                batchController.signal,
                DESK_TOOL_TIMEOUT_MS,
                batchContext.onSlowCall,
            );
        return batchContext.onResult
            ? work.then(res => {
                // A UI listener throwing must not reject the executor and
                // discard every other tool result in the Promise.all.
                try { batchContext.onResult?.(res); } catch { /* UI failure is local */ }
                return res;
            })
            : work;
    };

    const indexed = calls.map((call, index) => ({ call, index }));
    const parallelBatch = indexed.filter(item => !STATEFUL_DESK_TOOLS.has(item.call.name));
    const sequentialBatch = indexed.filter(item => STATEFUL_DESK_TOOLS.has(item.call.name));
    const results = new Array<DeskToolResult>(calls.length);

    try {
        const parallelPromise = Promise.all(
            parallelBatch.map(async ({ call, index }) => {
                results[index] = await runOne(call);
            }),
        );

        const sequentialPromise = (async () => {
            for (const { call, index } of sequentialBatch) {
                if (batchController.signal.aborted && call.name !== 'ask_user_input') {
                    results[index] = rejectedResult(call, `${call.name} rejected: the turn was stopped before this action ran.`);
                    continue;
                }
                results[index] = await runOne(call);
            }
        })();

        await Promise.all([parallelPromise, sequentialPromise]);
        return results;
    } finally {
        context.signal?.removeEventListener('abort', onParentAbort);
    }
}

/** Parse OpenAI-style tool_calls from a chat message. */

/**
 * Bounded tool loop before the final streamed analysis reply.
 * chat_completions: native tools. Other formats: text-protocol tags.
 */

/** The shapes are this file's own: `skill_index` answers with JSON carrying
 *  `"skills":[…]` and `"version":"<8 hex>"`, and a head `skill_view` answers
 *  with a block that starts `# <slug>\nName: …\nDescription: …\nVersion: <8 hex>`.
 *  Text-protocol seats carry the same strings inside a plain message, so this
 *  scans CONTENT rather than tool-call records and covers both wire shapes.
 *  Exported so a contract can pin it — a receipt the loop cannot recover from
 *  its own transcript is a round-trip the trader pays for. */

/**
 * Stream a chat reply with an optional bounded desk-tool loop first.
 * Used by analysis, debate rebuttals/clarifications, and moderator turns
 * so every seat can look up live data anytime Desk Tools is enabled.
 */
export { runStreamingTurn, withDeskToolsSystemPrompt } from './turnHandlers';
