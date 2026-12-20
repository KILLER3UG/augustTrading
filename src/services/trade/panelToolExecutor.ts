/**
 * panelToolExecutor — the dock's desk-tool sink for the LIVE canvas.
 *
 * A pure move out of chatTurnRunner: the chart actions (draw_on_chart,
 * draw_detected, draw_tool_levels, mark_trade_levels, clear_chart_drawings,
 * inspect_chart_image), the watch/schedule harness, the decision-card
 * proposals and present_trade land here because they touch the live canvas
 * or the running turn's entry. The market executor in DeskToolsService never
 * sees them.
 */

import type { LoggedTrade } from '../../types';
import type { ChartSnapshot } from '../../components/trade/TradingChart';
import type { DeskToolCall, DeskToolResult } from '../analysis/DeskToolsService';
import type { HybridDataPacket } from '../analysis/HybridIntelligenceService';
import { isBlockedInPlanMode } from '../../utils/toolKinds';
import { phtClock } from '../../utils/timezone';
import { baseOf, quoteOf } from '../../utils/symbol';
import { intervalSeconds } from '../../utils/chartIntervals';
import * as chatStore from './chatStore';
import * as watchService from './watchService';
import * as levelWatch from './levelWatchService';
import { parsePriceWatch, parseTimeWake } from './chartTriggers';
import { ensureNotifyPermission } from '../infrastructure/notify';
import { runPresentTrade } from './presentTradeTool';
import { liveMarkForSymbol, sameSymbol } from './symbolMark';
import {
    describeDrawingsForModel, drawingFromChartTool, drawingsFromDetectedPattern, drawingsFromLevelTool, type ChartDrawing,
} from './chartDrawings';
import { drawToolLevelsFromCall } from './drawToolLevels';
import { describeLevelAccuracyForModel, levelAccuracy, planValidityMs, scoreDrawnShape, type WatchPlan } from './tradePlanLevels';
import type { CaptureSnapshot } from './toolTurn';

const hybridService = (): Promise<typeof import('../analysis/HybridIntelligenceService')> => import('../analysis/HybridIntelligenceService');

/** Everything the dock's live-canvas executor needs from the runner. */
export interface PanelToolDeps {
    /** The chart the panel is mounted under. */
    symbol: string;
    /** The dock seat's tool allow-list (desk set + chart actions). */
    allowedTools: string[];
    /** The user's logged trades (desk-tool recall). */
    trades: LoggedTrade[];
    /** The user's own drawings PLUS the model's marks. */
    allDrawings: ChartDrawing[];
    /** Plain-data snapshot of everything the canvas currently displays. */
    getChartSnapshot?: () => ChartSnapshot | null;
    /** The chart's PNG capture, wired on the dock only. */
    captureChartPng?: () => string | null;
    /** Desk-tool drawing surface (draw_on_chart / mark_trade_levels). */
    addModelDrawings?: (drawings: ChartDrawing[], turn?: PanelTurnContext) => void;
    /** Clear only the model's own shapes (clear_chart_drawings scope=model). */
    clearModelDrawings?: (turn?: PanelTurnContext) => void;
    /** Clear model + user shapes (scope=all — only on the user's request). */
    clearAllDrawings?: (turn?: PanelTurnContext) => void;
    /** Report a presented plan to the harness level-watch. */
    onPlanPresented?: (plan: WatchPlan, turn?: PanelTurnContext) => void;
}

/** The per-turn holder for the plan a `present_trade` minted, written by the
 *  structured sink callbacks and read by `ToolTurnRequest.capturePlan` at turn
 *  end (the training recorder's join key, from the structured path). */
export interface PlanCapture {
    planId: string | null;
    symbol: string | null;
    playbookId: string | null;
    snapshot: CaptureSnapshot | null;
}

/** Identity of a RUNNING model turn, captured the moment it starts. Every
 *  side-effect of a panel tool (proposal card attach, drawing persistence,
 *  level-watch arming) must resolve WHO IT BELONGS TO from this object —
 *  never from the panel's render-snapshot view state (`activeId`, or a
 *  shared "current entry" ref). A harness turn or a background session's
 *  turn keeps running while the user switches sessions/symbols; keying its
 *  output off the VIEWED session made proposals and drawings land in the
 *  wrong transcript (deep-dive 2026-09-15, per-turn identity class).
 *  Re-exported by TradeChatPanel so the canvas owner (TradeView) can
 *  persist against it too. */
export interface PanelTurnContext {
    /** The session the turn runs in. */
    sid: string;
    /** The streaming AI entry the turn writes into. */
    entryId: string;
    /** The chart the turn started under. */
    symbol: string;
    interval: string;
}

/** Downscale a captured chart data-URL so the tool result stays inside a
 *  sane wire budget. Best-effort: any failure (node, private mode, a decode
 *  error) resolves the ORIGINAL — the receipt is honest either way. */
const shrinkChartImageDataUrl = (dataUrl: string, maxDim = 1280): Promise<string> =>
    new Promise(resolve => {
        try {
            if (typeof document === 'undefined' || dataUrl.length < 400_000) return resolve(dataUrl);
            const img = new Image();
            img.onload = () => {
                try {
                    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.max(1, Math.round(img.width * scale));
                    canvas.height = Math.max(1, Math.round(img.height * scale));
                    const ctx = canvas.getContext('2d');
                    if (!ctx) return resolve(dataUrl);
                    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                    const out = canvas.toDataURL('image/png');
                    resolve(out.length > 0 ? out : dataUrl);
                } catch {
                    resolve(dataUrl);
                }
            };
            img.onerror = () => resolve(dataUrl);
            img.src = dataUrl;
        } catch {
            resolve(dataUrl);
        }
    });

export const executePanelTool = async (call: DeskToolCall, turn: PanelTurnContext, deps: PanelToolDeps, planCapture?: PlanCapture): Promise<DeskToolResult | null> => {
    const {
        symbol, allowedTools: TRADE_TOOLS, trades, allDrawings,
        getChartSnapshot, captureChartPng, addModelDrawings,
        clearModelDrawings, clearAllDrawings, onPlanPresented,
    } = deps;
    const name = call.name;
    if (chatStore.getPlanMode(turn.sid) && isBlockedInPlanMode(name)) {
        return {
            toolCallId: call.id,
            name,
            ok: false,
            content: JSON.stringify({
                ok: false,
                error: 'plan_mode_locked',
                tool: name,
                reason: `${name} is locked on a /plan turn (read-only). Send the request without /plan to execute or write.`,
            }),
        };
    }
    if (name !== 'draw_on_chart' && name !== 'draw_detected' && name !== 'draw_tool_levels' && name !== 'mark_trade_levels' && name !== 'clear_chart_drawings'
        && name !== 'present_trade' && name !== 'watch_price' && name !== 'wake_me' && name !== 'cancel_watch'
        && name !== 'inspect_chart_image'
        && name !== 'correct_trade_outcome' && name !== 'update_trade' && name !== 'close_trade' && name !== 'propose_risk_change'
        && name !== 'propose_strategy_activation' && name !== 'propose_ai_setting_change'
        && name !== 'propose_session_plan' && name !== 'propose_rule_change'
        && !(name === 'propose_self_change' && call.arguments?.kind === 'setting')
        && name !== 'get_setup_history_stats' && name !== 'playbook_attribution' && name !== 'get_trade_log' && name !== 'risk_state') return null;
    const args = call.arguments ?? {};
    const receipt = (ok: boolean, content: string): DeskToolResult => ({ toolCallId: call.id, name, ok, content });
    // The chart snapshot is shared by every drawing branch: its live mark
    // is stamped onto each shape (drawnPrice) so describeDrawingsForModel
    // can later tell the model how far price has moved since the shape was
    // made — the difference between a fresh level and a stale one.
    const snap = getChartSnapshot?.() ?? null;
    const drawnPrice = snap?.markPrice ?? null;
    // CANVAS HONESTY (residual of the per-turn identity refactor): the
    // snapshot is the VIEWED canvas, but a turn keeps running after the
    // user switches instruments. When the two disagree, every stamp taken
    // from it — drawnPrice, the bars-ago anchor, the arm-time stale call —
    // is NOT the turn's coin's live data. Say so in the receipt instead of
    // silently stamping the viewed coin's numbers onto another coin's
    // turn (the text-level half of the identity class; the canvas itself
    // stays owned by TradeView).
    const canvasSymbol = snap && typeof snap.symbol === 'string' && snap.symbol ? snap.symbol : '';
    const crossCanvas = !!canvasSymbol && !!turn.symbol && canvasSymbol !== turn.symbol;
    const canvasNote = crossCanvas
        ? ` NOTE: the canvas shows ${canvasSymbol}; this snapshot was taken while the turn was on ${turn.symbol} — treat its prices/bar times as stale for ${turn.symbol}, not as its live mark.`
        : '';
    // ── inspect_chart_image — the model's VISUAL read of the live canvas ──
    // Offered only for vision-capable active models with a wired capture
    // (see the chartDefs filter); the PNG rides back as a real image part
    // on the follow-up turn, next to the deterministic data.
    if (name === 'inspect_chart_image') {
        const png = captureChartPng?.();
        if (!png) {
            return receipt(false, 'inspect_chart_image: no chart canvas is available to capture right now — the chart may not be mounted on this surface.');
        }
        const image = await shrinkChartImageDataUrl(png);
        if (!image || !image.startsWith('data:image')) {
            return receipt(false, 'inspect_chart_image: the canvas capture failed — nothing was attached.');
        }
        return {
            toolCallId: call.id,
            name,
            ok: true,
            content: `Chart image captured (${Math.max(1, Math.round(image.length / 1024))} KB, candles + studies + every committed drawing, yours included) — it is attached below for visual inspection alongside the deterministic numbers.`,
            imagePart: { type: 'image_url', image_url: { url: image } },
        };
    }
    // ── Watch / schedule harness (model arms a price trigger or a time
    //    wake-up; the harness wakes it back up when the condition holds).
    if (name === 'watch_price' || name === 'wake_me') {
        const makeId = (): string => `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const nowMs = Date.now();
        // Arming a watch is an explicit "alert me later" — request the OS
        // notification permission NOW so the grant exists when the trigger
        // fires minutes/hours from now (a permission prompt at fire time
        // would be too late, or silently dropped).
        void ensureNotifyPermission();
        if (name === 'watch_price') {
            const { watch, error } = parsePriceWatch(args, { symbol: turn.symbol, makeId, nowMs });
            if (error || !watch) return receipt(false, `watch_price rejected: ${error ?? 'invalid'}`);
            // The canvas mark is only this watch's price when the canvas is
            // the same coin AND the turn has not drifted off it (canvasNote).
            // Otherwise the service decides from its own feed.
            const markHint = !crossCanvas && canvasSymbol === watch.symbol ? drawnPrice : null;
            // The wake belongs to the thread that armed it.
            watch.sid = turn.sid;
            if (watchService.arm(watch, markHint) === 'refused') {
                // The refusal IS the answer: say what is already true instead
                // of arming a trigger that would only announce history.
                return receipt(false, `watch_price refused: ${watch.symbol} already satisfies "${watch.condition} ${watch.price}" at the live mark, so there is nothing to watch and no alert will ever come. Tell the user that condition is here NOW (read the tape if you need the fresh number), or arm a level the market has not reached.`);
            }
            return receipt(true, `Watch ${watch.id} armed: ${watch.symbol} ${watch.condition} ${watch.price}, expires ${phtClock(watch.expiresAt)} PHT. The harness will wake you with a [HARNESS TRIGGER] the first time it holds — then it lapses. Tell the user you are watching for it.`);
        }
        const { wake, error } = parseTimeWake(args, { symbol: turn.symbol, makeId, nowMs });
        if (error || !wake) return receipt(false, `wake_me rejected: ${error ?? 'invalid'}`);
        wake.sid = turn.sid;
        watchService.arm(wake);
        return receipt(true, `Scheduled wake ${wake.id} at ${phtClock(wake.atMs)} PHT (in ${Math.round((wake.atMs - nowMs) / 60_000)}m). The harness will signal you then to re-check ${wake.symbol}: "${wake.note}".`);
    }
    if (name === 'cancel_watch') {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
        let n = 0;
        for (const id of ids) if (watchService.cancel(id)) n += 1;
        if (args.allForSymbol) {
            // The SAME canonicalization chartTriggers applies at arm time
            // (baseOf+quoteOf: 'BTC' → 'BTCUSDT'). Plans now live under the
            // normalized full form, so a raw toUpperCase() target could
            // never match a watch the model armed as bare 'BTC' — compare
            // canonically on BOTH sides to stay robust to legacy rows.
            const target = String(args.symbol ?? turn.symbol).trim();
            const canon = target ? `${baseOf(target)}${quoteOf(target)}` : '';
            n += watchService.cancelWhere(w => (w.symbol.trim() ? `${baseOf(w.symbol)}${quoteOf(w.symbol)}` : w.symbol) === canon);
        }
        const left = watchService.list().map(w => w.id);
        return receipt(true, n > 0
            ? `Cancelled ${n} watch${n === 1 ? '' : 'es'}. Still armed: ${left.join(', ') || 'none'}.`
            : `Nothing to cancel (ids: ${ids.join(', ') || '—'}). Still armed: ${left.join(', ') || 'none'}.`);
    }
    // ── The decision-card tools (audit P-6; plan principle 5) ──────────
    // correct_trade_outcome / update_trade / close_trade only RECORD a
    // proposal in their own stores (the shared executor validates and
    // stores; neither writes a journal row nor touches the watch). This
    // sink then attaches the pending proposal to THIS turn's entry — the
    // same patch chatSurfaceTurn makes onto the canonical row — so the
    // dock renders the confirm card. The card holds no authority: the
    // write happens only when the trader confirms, through App's journal
    // and watch handlers.
    if (name === 'correct_trade_outcome' || name === 'update_trade' || name === 'close_trade' || name === 'propose_risk_change' || name === 'propose_strategy_activation' || name === 'propose_ai_setting_change'
        || name === 'propose_session_plan' || name === 'propose_rule_change'
        || (name === 'propose_self_change' && call.arguments?.kind === 'setting')) {
        const { executeDeskTool } = await import('../analysis/DeskToolsService');
        const result = await executeDeskTool(call, {
            defaultSymbol: turn.symbol ?? null,
            allowedTools: TRADE_TOOLS,
            trades,
        });
        if (result.ok && turn.entryId) {
            if (name === 'correct_trade_outcome') {
                const { pendingSettlementCorrection } = await import('./settlementCorrection');
                // The store keys by the TRIMMED id (checkSettlementCorrection
                // trims), so the read-back must trim too — a padded id would
                // store the proposal and then miss it here.
                const tradeId = typeof call.arguments?.tradeId === 'string' ? call.arguments.tradeId.trim() : '';
                const proposal = pendingSettlementCorrection(tradeId);
                if (proposal) {
                    chatStore.mutate(turn.sid, s => ({
                        ...s,
                        entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, settlementCorrection: proposal } : en)),
                    }));
                }
            } else if (name === 'propose_risk_change') {
                const { pendingRiskChange } = await import('./riskChangeProposal');
                const target = typeof call.arguments?.target === 'string' ? call.arguments.target : '';
                const proposal = pendingRiskChange(target as never);
                if (proposal) {
                    chatStore.mutate(turn.sid, s => ({
                        ...s,
                        entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, riskChange: proposal } : en)),
                    }));
                }
            } else if (name === 'propose_ai_setting_change' || (name === 'propose_self_change' && call.arguments?.kind === 'setting')) {
                const { pendingAiSettingChange } = await import('./aiSettingProposal');
                const target = typeof call.arguments?.target === 'string' ? call.arguments.target : '';
                const proposal = pendingAiSettingChange(target as never);
                if (proposal) {
                    chatStore.mutate(turn.sid, s => ({
                        ...s,
                        entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, aiSettingChange: proposal } : en)),
                    }));
                }
            } else if (name === 'propose_session_plan') {
                const { pendingSessionPlan } = await import('./sessionPlan');
                const proposal = pendingSessionPlan();
                if (proposal) {
                    chatStore.mutate(turn.sid, s => ({
                        ...s,
                        entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, sessionPlan: proposal } : en)),
                    }));
                }
            } else if (name === 'propose_rule_change') {
                const { pendingRuleProposal } = await import('../learning/candidateRuleLoop');
                // Key on the proposed pattern, not the oldest pending map
                // slot — a second proposal for another pattern must attach
                // ITS OWN card to this turn's entry.
                const key = typeof args.patternKey === 'string' ? args.patternKey : undefined;
                const proposal = pendingRuleProposal(key);
                if (proposal) {
                    chatStore.mutate(turn.sid, s => ({
                        ...s,
                        entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, ruleProposal: proposal } : en)),
                    }));
                }
            } else if (name === 'propose_strategy_activation') {
                const { pendingStrategyActivation } = await import('./strategyActivation');
                const slug = typeof call.arguments?.slug === 'string' ? call.arguments.slug : '';
                const proposal = pendingStrategyActivation(slug.trim());
                if (proposal) {
                    chatStore.mutate(turn.sid, s => ({
                        ...s,
                        entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, strategyActivation: proposal } : en)),
                    }));
                }
            } else {
                const { pendingTradeAction } = await import('./tradeActionProposal');
                const planId = typeof call.arguments?.planId === 'string' ? call.arguments.planId.trim() : '';
                const proposal = pendingTradeAction(planId);
                if (proposal) {
                    chatStore.mutate(turn.sid, s => ({
                        ...s,
                        entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, tradeAction: proposal } : en)),
                    }));
                }
            }
        }
        return result;
    }
    // present_trade: draw the plan, arm the harness level-watch, and surface a
    // "Log this trade" card on the streaming entry. The TRANSITION lives in
    // services/trade/presentTradeTool — the Agents surface presents the same plan
    // P-5's rendering half: the stats tools are READS whose output must
    // reach the trader as a CARD, not as prose the model restates.
    // Parse the receipt into a snapshot and attach it to THIS turn's
    // entry — the card holds the receipt's own fields, so it can never
    // disagree with the tool (a failed parse attaches nothing: prose from
    // a non-JSON receipt stays prose).
    if (name === 'get_setup_history_stats' || name === 'playbook_attribution' || name === 'get_trade_log' || name === 'risk_state') {
        const { executeDeskTool } = await import('../analysis/DeskToolsService');
        const result = await executeDeskTool(call, {
            defaultSymbol: turn.symbol ?? null,
            allowedTools: TRADE_TOOLS,
            trades,
        });
        if (result.ok && turn.entryId) {
            const { statsCardFromReceipt } = await import('./statsCard');
            const card = statsCardFromReceipt(name, result.content);
            if (card.ok) {
                chatStore.mutate(turn.sid, st => ({
                    ...st,
                    entries: st.entries.map(en => (en.id === turn.entryId ? { ...en, statsCard: card.snapshot } : en)),
                }));
            }
        }
        return result;
    }
    // through the same rules — so everything below is the DOCK'S SINK: four
    // writes onto the running entry, plus the canvas and the watch only this
    // surface owns.
    if (name === 'present_trade') {
        const planModeActive = chatStore.getPlanMode(turn.sid);
        let mintedPlanId = '';
        const mintedRef: { proposal: import('./proposedTrade').TradeProposal | null } = { proposal: null };
        const result = await runPresentTrade(
            { call, symbol: turn.symbol, interval: turn.interval, trades, drawnPrice, crossCanvas, canvasNote, canvasSymbol: canvasSymbol || null, watchable: !planModeActive, planMode: planModeActive },
            {
                setProposal: p => {
                    mintedPlanId = p.planId ?? '';
                    mintedRef.proposal = p;
                    // THE turn's entry — not "whatever is streaming in the viewed
                    // session": the card must land in this run's transcript even if
                    // the user switched sessions mid-stream.
                    if (turn.entryId) chatStore.mutate(turn.sid, s => ({ ...s, entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, proposal: p } : en)) }));
                },
                setGate: gate => {
                    // Patch only while this exact row still carries this plan. If the
                    // turn was stopped, the session closed, or the user cancelled the
                    // card, the map finds nothing and the late answer is a no-op.
                    if (!mintedPlanId) return;
                    chatStore.mutate(turn.sid, s => ({
                        ...s,
                        entries: s.entries.map(en => (en.id === turn.entryId && en.proposal?.planId === mintedPlanId
                            ? { ...en, proposal: { ...en.proposal, gate } } : en)),
                    }));
                },
                ...(addModelDrawings ? { addDrawings: (list: ChartDrawing[]) => addModelDrawings(list, turn) } : {}),
                ...(!planModeActive && onPlanPresented ? { armPlan: (plan: WatchPlan) => onPlanPresented(plan, turn) } : {}),
                // A Stop on this run kills the scan too: an answer that arrives for a
                // turn the user already cancelled must not resurrect its card.
                onAbort: fn => { chatStore.getController(turn.sid)?.signal.addEventListener('abort', fn, { once: true }); },
                // The training corpus hears the plan from the structured
                // path (see ToolTurnRequest.capturePlan) — not from a regex
                // over this receipt's prose.
                ...(planCapture ? {
                    onCapturePlan: p => {
                        planCapture.planId = p.planId;
                        planCapture.symbol = p.symbol;
                        planCapture.playbookId = p.playbookId;
                    },
                    onCaptureSnapshot: snap => { planCapture.snapshot = snap; },
                } : {}),
            },
        );
        // Conditional verification loop (D2): run the bounded 1-pass LLM
        // adversary critique ONLY when >= 2 deterministic conflict flags
        // fire. When < 2 flags fire, skip the LLM call completely (zero
        // extra latency/tokens), stamp a deterministic clear verdict, and
        // arm the watch immediately (unless Plan Mode is active).
        if (mintedRef.proposal?.planId && !planModeActive && typeof result.content === 'string') {
            // O-26: the receipt states the entry window and how the desk's
            // presented plans have filled, so the next plan is made knowing
            // how many of its entries were never reached.
            const fills = levelWatch.planFillStats();
            const n = fills.filled + fills.expired;
            result.content += `
Entry window: ${Math.round(planValidityMs(turn.interval) / 3_600_000)} h; untouched by then the plan expires as a no-fill. Presented plans so far: ${fills.filled} reached entry, ${fills.expired} expired untouched${fills.fillRate !== null ? ` (fill rate ${Math.round(fills.fillRate * 100)}% of ${n})` : ' (too few to read a rate)'}.`;
        }
        if (mintedRef.proposal?.planId) {
            const reviewedProposal = mintedRef.proposal;
            const conflictFlags = reviewedProposal.conflictFlags ?? [];
            const reviewedPlan = {
                planId: reviewedProposal.planId!,
                symbol: reviewedProposal.symbol,
                direction: reviewedProposal.direction,
                entry: reviewedProposal.entry,
                stopLoss: reviewedProposal.stopLoss,
                takeProfits: reviewedProposal.takeProfits,
                ...(reviewedProposal.interval ? { interval: reviewedProposal.interval } : {}),
            };
            if (conflictFlags.length < 2) {
                const clearAdversary = {
                    verdict: 'APPROVE' as const,
                    objections: [] as string[],
                    invalidationCheck: 'Deterministic 5-check conflict sensor clear (<2 flags); LLM critique skipped.',
                    at: Date.now(),
                    plan: reviewedPlan,
                };
                if (onPlanPresented && !chatStore.getPlanMode(turn.sid)) {
                    onPlanPresented(reviewedPlan, turn);
                }
                chatStore.mutate(turn.sid, st => ({
                    ...st,
                    entries: st.entries.map(en => (en.id === turn.entryId && en.proposal?.planId === mintedPlanId
                        ? { ...en, proposal: { ...en.proposal!, adversary: clearAdversary } } : en)),
                }));
            } else {
                const snap = getChartSnapshot?.() ?? null;
                // The canvas is evidence for THIS plan only when it shows the
                // plan's coin. A ZEC plan reviewed while the chart shows BTC
                // gets ZEC's own fresh mark (or null) and no borrowed BTC
                // candles/ATR — a review against another coin's tape VETOed a
                // sound plan as "already through its stop".
                const onCanvas = !!snap && sameSymbol(snap.symbol, reviewedPlan.symbol);
                void import('./adversaryReview').then(ar => ar.runAdversaryReview({
                    plan: reviewedPlan,
                    markPrice: liveMarkForSymbol(reviewedPlan.symbol, snap),
                    atr: onCanvas ? snap?.atr14 ?? null : null,
                    candles: onCanvas ? snap?.evalCandles ?? [] : [],
                    calibration: null,
                    conflictFlags,
                })).then(review => {
                    const adversary = { ...review, plan: reviewedPlan };
                    if (review.verdict !== 'VETO' && onPlanPresented && !chatStore.getPlanMode(turn.sid)) {
                        onPlanPresented(reviewedPlan, turn);
                    }
                    chatStore.mutate(turn.sid, st => ({
                        ...st,
                        entries: st.entries.map(en => (en.id === turn.entryId && en.proposal?.planId === mintedPlanId
                            ? { ...en, proposal: { ...en.proposal!, adversary } } : en)),
                    }));
                }).catch(() => { /* an absent review is the honest state */ });
            }
        }
        return result;
    }

    if (name === 'clear_chart_drawings') {
        const scope = args.scope === 'all' ? 'all' : 'model';
        if (!clearModelDrawings && !clearAllDrawings) return receipt(false, 'clear_chart_drawings: no chart is attached to this session.');
        if (scope === 'all') clearAllDrawings?.(turn);
        else clearModelDrawings?.(turn);
        return receipt(true, scope === 'all'
            ? 'Cleared ALL drawings (the model\'s marks and the user\'s own shapes) from the chart.'
            : 'Cleared the model\'s own drawings from the chart (the user\'s shapes were kept).');
    }
    if (!addModelDrawings) return receipt(false, `${name}: no chart is attached to this session.`);
    // Whether a drawn shape is actually ON SCREEN. repaint() clips to the
    // plot rect, so a price outside the visible scale is discarded
    // silently and a trend anchored past the window never appears — and the
    // receipt used to say "The user sees it now" either way. The model was
    // told its work landed, and had no way to learn otherwise.
    const vis = snap?.visibleRange ?? null;
    const inView = (p: number): boolean =>
        vis ? p >= vis.priceLow && p <= vis.priceHigh : true;
    /** Only claims visibility when it is known; never guesses either way. */
    const visibility = (drawings2: { points: { p: number }[] }[]): string => {
        if (!vis) return '';
        const off = drawings2.filter(d => !d.points.every(pt => inView(pt.p)));
        if (off.length === 0) return ' The user sees these now.';
        if (off.length === drawings2.length) {
            return ` WARNING: every price is OUTSIDE the visible range ${Math.round(vis.priceLow)}–${Math.round(vis.priceHigh)} — repaint() clips there, so the user will NOT see this until the chart is scrolled or zoomed out.`;
        }
        return ` WARNING: ${off.length} of ${drawings2.length} shapes fall outside the visible range ${Math.round(vis.priceLow)}–${Math.round(vis.priceHigh)} and will be clipped until the user scrolls or zooms out.`;
    };
    // How the model's OWN earlier levels have done. A seat could put twenty
    // levels on this chart and every one would be unmeasured forever, so a
    // model that draws nonsense and one that draws structure were
    // indistinguishable — and the model never learned which it was. This
    // closes that loop on the receipt it already receives.
    const drawnLevelStanding = (s: ChartSnapshot | null): string => {
        if (!s) return '';
        // The GENERALIZED scorer (scoreDrawnShape), not the hline-only
        // one: every judgeable shape the model drew — lines, diagonals,
        // channels, zones, fibs, position levels — reports how the tape
        // has treated it since it was drawn. Silence while nothing is
        // judgeable: a standing score over two fresh bars is noise, and a
        // model that learns to trust it would be learning a habit, not a
        // fact.
        const shapes = (s.modelDrawings ?? []).filter(
            (x) => x.points.length > 0
                && (x.kind === 'hline' || x.kind === 'trend' || x.kind === 'ray'
                    || x.kind === 'channel' || x.kind === 'rect' || x.kind === 'fib'
                    || x.kind === 'long_position' || x.kind === 'short_position'),
        );
        if (shapes.length === 0) return '';
        const bars = (s.evalCandles && s.evalCandles.length >= 30 ? s.evalCandles : s.candles) as never;
        const scores = shapes.map((x) =>
            scoreDrawnShape(x, bars, {
                barSeconds: intervalSeconds(s.interval),
                priceScaleMode: s.priceScaleMode,
            }),
        );
        if (levelAccuracy(scores).judged === 0) return '';
        return ` ${describeLevelAccuracyForModel(scores)}`;
    };
    if (name === 'mark_trade_levels') {
        const { drawings, error } = drawingsFromLevelTool(args, {
            drawnPrice,
            symbol: turn.symbol,
            interval: turn.interval,
            existing: allDrawings,
        });
        if (error) return receipt(false, `mark_trade_levels rejected: ${error}`);
        addModelDrawings(drawings, turn);
        const listed = drawings.map(d => `${d.shortId ? `${d.shortId} ` : ''}${d.label} ${d.points[0].p}`).join(', ');
        return receipt(true, `Marked on the chart: ${listed}.${visibility(drawings)}${canvasNote}`);
    }
    // draw_detected — the model NAMES the structure, the detector's own
    // anchors place it. This removes the round trip where a pattern reached
    // the model as the sentence "Shoulders at ~62150.00" and the model
    // passed 62150 back as a price, so the level was wrong by construction
    // whenever the read or the restatement lost a digit. Nothing could
    // catch that, because the drawing and the pattern were never related.
    if (name === 'draw_detected') {
        const wanted = String(args.pattern ?? '').trim().toLowerCase();
        if (!wanted) return receipt(false, 'draw_detected rejected: "pattern" is required — name a structure from the packet geometry table.');
        let packet: HybridDataPacket | undefined;
        try {
            packet = await (await hybridService()).fetchHybridData(symbol);
        } catch (e) {
            return receipt(false, `draw_detected could not reach the detector: ${e instanceof Error ? e.message : 'fetch failed'}. Draw it by hand with draw_on_chart instead.`);
        }
        const perTf = packet?.chartPatterns ?? {};
        const available = Object.entries(perTf).flatMap(([tf, list]) =>
            (list ?? []).map(p => ({ tf, p }))
        );
        if (available.length === 0) {
            return receipt(false, 'draw_detected: the detector found no structures on this chart right now. Nothing to draw.');
        }
        const hit = available.find(({ p }) => p.name.toLowerCase() === wanted)
            ?? available.find(({ p }) => p.name.toLowerCase().includes(wanted));
        if (!hit) {
            const names = [...new Set(available.map(({ p }) => p.name))].join(', ');
            return receipt(false, `draw_detected: no structure named "${args.pattern}". The detector currently sees: ${names}.`);
        }
        const { drawings, error } = drawingsFromDetectedPattern(hit.p, {
            drawnPrice,
            symbol: turn.symbol,
            interval: hit.tf || turn.interval,
            existing: allDrawings,
        });
        if (error) return receipt(false, `draw_detected rejected: ${error}`);
        addModelDrawings(drawings, turn);
        const confirmed = hit.p.touches >= 3;
        return receipt(
            true,
            `Drew the detected ${hit.p.name} (${hit.tf}) at the measured anchors: ${drawings.map(x => x.points.map(pt => pt.p).join('→')).join(', ')}. `
            + `The market reached that line ${hit.p.touches} time${hit.p.touches === 1 ? '' : 's'} — ${confirmed ? 'confirmed' : 'NOT confirmed; treat it as an assumption, not a setup'}.`
            + `${visibility(drawings)}${canvasNote}`
        );
    }
    // draw_tool_levels — the market tools' chart half. The model NAMES the
    // tool (and optionally which labels it wants); the app RE-RUNS the
    // tool fresh and draws at the computed prices. Same rule as
    // draw_detected: the drawing and the computation cannot disagree,
    // because the model never restates a number.
    if (name === 'draw_tool_levels') {
        // The ONE shared core (also used by the Chat surface's store-backed
        // executor): re-run the named tool FRESH and draw at its prices.
        const { drawings: drawings2, error, tool: wantedTool } = await drawToolLevelsFromCall(args, {
            symbol: turn.symbol,
            interval: turn.interval,
            existing: allDrawings,
            visibleRange: snap?.visibleRange ?? null,
            lastBarTime: snap && snap.candles.length > 0 ? snap.candles[snap.candles.length - 1].time : undefined,
            drawnPrice,
        });
        if (error) return receipt(false, `draw_tool_levels rejected: ${error}`);
        addModelDrawings(drawings2, turn);
        const listed = drawings2.map(d => `${d.shortId ? `${d.shortId} ` : ''}${d.label}${d.kind === 'rect' ? ' (zone)' : ''} @ ${d.points[0].p}`).join(', ');
        return receipt(true, `Drew ${wantedTool}'s computed levels at the tool's own prices: ${listed}.${visibility(drawings2)}${canvasNote}`);
    }
    // draw_on_chart — resolve bars-ago anchors against the newest candle.
    const lastBarTime = snap && snap.candles.length > 0
        ? snap.candles[snap.candles.length - 1].time
        : Math.floor(Date.now() / 1000);
    const { drawings, error, note } = drawingFromChartTool(args, {
        lastBarTime,
        barSeconds: intervalSeconds(turn.interval as never),
        drawnPrice,
        klines: snap?.candles,
        symbol: turn.symbol,
        interval: turn.interval,
        existing: allDrawings,
    });
    if (error) return receipt(false, `draw_on_chart rejected: ${error}`);
    addModelDrawings(drawings, turn);
    const d = drawings[0];
    const described = describeDrawingsForModel([d]).split('\n').slice(1).join(' ').trim();
    return receipt(true, `Drew on the chart: ${described || d.kind}.${note || ''}${visibility([d])}${drawnLevelStanding(snap)}${canvasNote}`);
};
