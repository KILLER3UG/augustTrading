import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolResult } from '../types';
import { rejectedResult } from '../toolResults';
import { asString } from '../internal';
import { getActiveUsername } from '../../../../utils/activeUser';
import { coerceToolArguments, formatTypedRepairRejection, recordCoercionAudit } from '../../toolArgCoercionCore';
import { getPaperAccount, paperAccountSnapshot, submitPaperOrder } from '../../../paper/PaperBrokerService';
import type { PaperOrderAction, PaperSide } from '../../../paper/paperCore';
import { notesFromTool, undocumentedOrder } from '../../../paper/paperNotes';
import { recentTradesForAgent } from '../../../journal/tradeRecords';
import { paperAccountContent, paperOrderContent } from '../paperToolContent';
import {
    ensureAgentProfile,
    listProfilesWithSummary,
    normalizeProfileName,
    resolveExistingProfileName,
    setupAgentProfile,
} from '../../../infrastructure/profileDirectory';

export const resolveExistingTargetProfile = async (
    rawProfile: unknown,
    contextProfile?: string,
): Promise<{ ok: true; username: string } | { ok: false; error: string }> => {
    const requested = typeof rawProfile === 'string' && rawProfile.trim()
        ? rawProfile.trim()
        : (typeof contextProfile === 'string' && contextProfile.trim() ? contextProfile.trim() : '');
    const active = getActiveUsername() || 'default';
    if (!requested || requested.toLowerCase() === active.toLowerCase()) return { ok: true, username: active };
    const norm = normalizeProfileName(requested);
    if (!norm.ok) return norm;
    const match = await resolveExistingProfileName(norm.name);
    if (!match) {
        return {
            ok: false,
            error: `profile "${norm.name}" does not exist yet — call profile_setup({"name":"${norm.name}"}) or profile_create({"name":"${norm.name}"}) first`,
        };
    }
    return { ok: true, username: match };
};

const resolvePaperProfile = resolveExistingTargetProfile;

/**
 * profileHandlers — profile_list, profile_create, profile_setup, profile_use,
 * and profile-aware paper_account / paper_order.
 */
export async function runProfileOrPaperTool(
    call: DeskToolCall,
    context: DeskToolContext,
): Promise<DeskToolResult | DeskToolBody> {
    let content: string;

    switch (call.name) {
        case 'profile_list': {
            const summary = await listProfilesWithSummary();
            content = JSON.stringify({
                ok: true,
                kind: 'profile_list',
                sessionProfile: context.profileUsername ?? summary.activeProfile,
                ...summary,
            });
            break;
        }
        case 'profile_create': {
            const name = asString(call.arguments.name);
            const enablePaper = call.arguments.enable_paper !== false;
            const isBridge = typeof context.sessionId === 'string' && context.sessionId.startsWith('agent:');
            const bindSession = isBridge && call.arguments.bind_session !== false;
            const res = await ensureAgentProfile(name, { enablePaper, configuredBy: context.sessionId ?? 'agent' });
            if (!res.ok) return rejectedResult(call, `profile_create rejected: ${res.error}`);
            const body = JSON.stringify({
                ok: true,
                kind: 'profile_create',
                profile: res.username,
                created: res.created,
                paperEnabled: res.paperEnabled,
                sessionBound: bindSession,
                note: res.created
                    ? `Created isolated profile "${res.username}" (paper broker ${res.paperEnabled ? 'enabled' : 'disabled'}).${bindSession ? ' Session is now bound to this profile.' : ''}`
                    : `Profile "${res.username}" already exists — left untouched.${bindSession ? ' Session is now bound to this profile.' : ''}`,
            });
            return { toolCallId: call.id, name: call.name, ok: true, content: body, ...(bindSession ? { boundProfile: res.username } : {}) };
        }
        case 'profile_setup': {
            if (context.untrustedSeen) {
                return rejectedResult(call, 'profile_setup rejected: blocked on turns that read untrusted external content');
            }
            const name = asString(call.arguments.name);
            const isBridge = typeof context.sessionId === 'string' && context.sessionId.startsWith('agent:');
            const bindSession = isBridge && call.arguments.bind_session !== false;
            const res = await setupAgentProfile({
                name,
                bio: typeof call.arguments.bio === 'string' ? call.arguments.bio : undefined,
                tradingStyle: typeof call.arguments.trading_style === 'string' ? call.arguments.trading_style : undefined,
                instructions: typeof call.arguments.instructions === 'string' ? call.arguments.instructions : undefined,
                frameworks: Array.isArray(call.arguments.frameworks) ? call.arguments.frameworks.map(String) : undefined,
                preferredPairs: Array.isArray(call.arguments.preferred_pairs) ? call.arguments.preferred_pairs.map(String) : undefined,
                preferredTimeframes: Array.isArray(call.arguments.preferred_timeframes) ? call.arguments.preferred_timeframes.map(String) : undefined,
                enablePaper: call.arguments.enable_paper !== false,
                configuredBy: context.sessionId ?? 'agent',
            });
            if (!res.ok) return rejectedResult(call, `profile_setup rejected: ${res.error}`);
            const body = JSON.stringify({
                ok: true,
                kind: 'profile_setup',
                profile: res.username,
                created: res.created,
                paperEnabled: res.paperEnabled,
                agentProfile: res.agentProfile,
                instructionsSaved: res.instructionsSaved,
                memorySeeded: res.memorySeeded,
                sessionBound: bindSession,
                note: `${res.created ? 'Created and configured' : 'Updated'} profile "${res.username}" (paper equity/caps/history untouched).${bindSession ? ' This session is now bound to it — paper, signal, and memory tools will default to this profile automatically.' : ''}`,
            });
            return { toolCallId: call.id, name: call.name, ok: true, content: body, ...(bindSession ? { boundProfile: res.username } : {}) };
        }
        case 'profile_use': {
            const requested = asString(call.arguments.name).trim();
            const active = getActiveUsername() || 'default';
            const isBridge = typeof context.sessionId === 'string' && context.sessionId.startsWith('agent:');
            if (!requested) {
                content = JSON.stringify({
                    ok: true,
                    kind: 'profile_use',
                    boundProfile: context.profileUsername ?? null,
                    effectiveProfile: context.profileUsername ?? active,
                    activeUiProfile: active,
                });
                break;
            }
            const match = await resolveExistingProfileName(requested);
            if (!match) {
                return rejectedResult(call, `profile_use rejected: profile "${requested}" does not exist — call profile_setup({"name":"${requested}"}) first`);
            }
            if (!isBridge) {
                content = JSON.stringify({
                    ok: true,
                    kind: 'profile_use',
                    boundProfile: null,
                    sessionBound: false,
                    activeUiProfile: active,
                    note: `profile_use binds external MCP/CLI agent sessions; in-app turns stay on the active UI profile "${active}". Pass profile:"${match}" directly on individual tools to inspect "${match}".`,
                });
                break;
            }
            const body = JSON.stringify({
                ok: true,
                kind: 'profile_use',
                boundProfile: match,
                sessionBound: true,
                activeUiProfile: active,
                note: `Session bound to profile "${match}". Subsequent paper, signal, and memory calls default to "${match}" (you can still pass profile:"<other>" or scope:"global").`,
            });
            return { toolCallId: call.id, name: call.name, ok: true, content: body, boundProfile: match };
        }
        case 'paper_account': {
            const target = await resolvePaperProfile(call.arguments.profile, context.profileUsername);
            if (!target.ok) return rejectedResult(call, `paper_account rejected: ${target.error}`);
            const markPrices: Record<string, number> = {};
            if (typeof context.defaultSymbol === 'string' && typeof context.liveMarkPrice === 'number'
                && Number.isFinite(context.liveMarkPrice)) {
                markPrices[context.defaultSymbol] = context.liveMarkPrice;
            }
            const view = await paperAccountSnapshot(target.username, markPrices, Date.now());
            const body = paperAccountContent(view, recentTradesForAgent(await getPaperAccount(target.username)));
            const parsed = JSON.parse(body) as Record<string, unknown>;
            content = JSON.stringify({ profile: target.username, ...parsed });
            break;
        }
        case 'paper_order': {
            const target = await resolvePaperProfile(call.arguments.profile, context.profileUsername);
            if (!target.ok) return rejectedResult(call, `paper_order rejected: ${target.error}`);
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
            const receipt = undocumentedOrder(a) ?? await submitPaperOrder({
                action: a.action as PaperOrderAction,
                ...notesFromTool(a, context.sessionId),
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
                ...(typeof a.close_pct === 'number' ? { close_pct: a.close_pct } : {}),
                ...(resolvedSkillSlug ? { skill_slug: resolvedSkillSlug } : {}),
                ...(typeof a.thesis === 'string' ? { thesis: a.thesis } : {}),
            }, { username: target.username });
            const toolReceipt: Record<string, unknown> = { profile: target.username, ...receipt };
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
            content = paperOrderContent(toolReceipt as typeof receipt);
            break;
        }
        default:
            throw new Error(`runProfileOrPaperTool: ${call.name} is not handled here`);
    }

    return { content, pagingTail: '' };
}
