/**
 * `desk_settings_read` and `desk_settings_write`: how a connected agent sees and changes August's settings, for any
 * profile. `traderOnlySettings.ts` says what it must leave to the trader.
 */

import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolResult } from '../types';
import { rejectedResult } from '../toolResults';
import { asString } from '../internal';
import { getActiveUsername } from '../../../../utils/activeUser';
import { getHarnessSettings, saveHarnessSettings, type HarnessSettings } from '../../../../utils/harnessSettings';
import { isMarketVenue, setSelectedMarketVenue } from '../../../market/ExchangeAdapterService';
import { setIdleMotionEnabled } from '../../../desk/idleMotion';
import { testAlert } from '../../../infrastructure/alertService';
import { setTraderLearningEnabled } from '../../../learning/traderLearner';
import { setAutoJournalRule, type AutoJournalPolicy } from '../../../../utils/autoJournalRules';
import { getUserProfile, saveUserProfile } from '../../../infrastructure/dbService';
import { updatePaperConfigForUser } from '../../../paper/PaperBrokerService';
import type { CustomInstruction, UserSettings } from '../../../../types/user';
import { resolveExistingTargetProfile } from './profileHandlers';
import { readDeskSettingsSection, SETTINGS_READ_SECTIONS, type SettingsReadSection } from './deskSettingsReaders';
import { whyTraderOnly } from './traderOnlySettings';
import {
    checkPromptSafeText,
    emitSettingsWindowEvent,
    runDeskSettingsEntityWrite,
} from './deskSettingsEntityHandlers';

const rec = (v: unknown): Record<string, unknown> =>
    (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const optBool = (o: Record<string, unknown>, ...keys: string[]): boolean | undefined => {
    for (const k of keys) if (typeof o[k] === 'boolean') return o[k] as boolean;
    return undefined;
};
const optNum = (o: Record<string, unknown>, ...keys: string[]): number | undefined => {
    for (const k of keys) if (typeof o[k] === 'number' && Number.isFinite(o[k])) return o[k] as number;
    return undefined;
};
const optStr = (o: Record<string, unknown>, ...keys: string[]): string | undefined => {
    for (const k of keys) if (typeof o[k] === 'string') return o[k] as string;
    return undefined;
};

const persistProfileSettingsPatch = async (username: string, patch: Partial<UserSettings>): Promise<UserSettings> => {
    // Do NOT catch-to-null: an unreadable profile must fail rather than overwrite settings with defaults.
    const existing = await getUserProfile(username);
    const nextSettings: UserSettings = { ...(existing?.settings ?? { activeFrameworks: [] }), ...patch };
    await saveUserProfile(username, { settings: nextSettings, updatedAt: new Date().toISOString() });
    if (username.toLowerCase() === (getActiveUsername() || 'default').toLowerCase()) {
        emitSettingsWindowEvent('august:settings-sync', { settings: patch });
    }
    return nextSettings;
};

export async function runDeskSettingsTool(
    call: DeskToolCall,
    context: DeskToolContext,
): Promise<DeskToolResult | DeskToolBody> {
    if (call.name === 'desk_settings_read') {
        const rawSec = (asString(call.arguments.section) || 'all').trim().toLowerCase();
        const section = (SETTINGS_READ_SECTIONS as readonly string[]).includes(rawSec)
            ? rawSec as SettingsReadSection : null;
        if (!section) {
            return rejectedResult(call, `desk_settings_read rejected: unknown section "${rawSec}". Choose one of: ${SETTINGS_READ_SECTIONS.join(', ')}.`);
        }
        const target = await resolveExistingTargetProfile(call.arguments.profile, context.profileUsername);
        if (!target.ok) return rejectedResult(call, `desk_settings_read rejected: ${target.error}`);
        const promptId = asString(call.arguments.prompt_id).trim() || undefined;
        const payload = await readDeskSettingsSection(section, target.username, { promptId });
        return { content: JSON.stringify({ ok: true, kind: 'desk_settings_read', ...payload }), pagingTail: '' };
    }

    if (call.name !== 'desk_settings_write') throw new Error(`runDeskSettingsTool: ${call.name} is not handled here`);
    if (context.untrustedSeen) {
        return rejectedResult(call, 'desk_settings_write rejected: blocked on turns that read untrusted external content');
    }

    const isBridge = typeof context.sessionId === 'string' && context.sessionId.startsWith('agent:');
    if (!isBridge) {
        return rejectedResult(call, 'desk_settings_write rejected: only an agent the trader connected may use it. August proposes a setting on its card instead');
    }
    const section = asString(call.arguments.section).trim().toLowerCase();
    const action = (asString(call.arguments.action) || 'update').trim().toLowerCase();
    const patch = rec(call.arguments.patch ?? call.arguments.settings ?? call.arguments);
    const traderOnly = whyTraderOnly(section, action, patch);
    if (traderOnly) return rejectedResult(call, `desk_settings_write rejected: ${traderOnly}`);
    const target = await resolveExistingTargetProfile(call.arguments.profile, context.profileUsername);
    if (!target.ok) return rejectedResult(call, `desk_settings_write rejected: ${target.error}`);
    const user = target.username;

    switch (section) {
        case 'analysis': {
            const hPatch: Partial<HarnessSettings> = {};
            const deskTools = optBool(patch, 'deskToolsEnabled', 'desk_tools_enabled');
            if (deskTools !== undefined) hPatch.deskToolsEnabled = deskTools;
            const quant = optBool(patch, 'quantEngineEnabled', 'quant_engine_enabled');
            if (quant !== undefined) {
                if (!isBridge) return rejectedResult(call, 'desk_settings_write rejected: quantEngineEnabled requires full external agent access');
                hPatch.quantEngineEnabled = quant;
            }
            const fold = optBool(patch, 'autoFoldTools', 'auto_fold_tools');
            if (fold !== undefined) hPatch.autoFoldTools = fold;
            const banners = optBool(patch, 'alertBanners', 'alert_banners');
            if (banners !== undefined) hPatch.alertBanners = banners;
            const sound = optBool(patch, 'alertSound', 'alert_sound');
            if (sound !== undefined) hPatch.alertSound = sound;
            const effort = optStr(patch, 'responseEffort', 'response_effort');
            if (effort !== undefined) {
                if (effort !== 'fast' && effort !== 'quality') return rejectedResult(call, `desk_settings_write rejected: responseEffort must be "fast" or "quality"`);
                hPatch.responseEffort = effort;
            }
            const tMode = optStr(patch, 'transcriptViewMode', 'transcript_view_mode');
            if (tMode !== undefined) {
                if (tMode !== 'calm' && tMode !== 'normal' && tMode !== 'audit') return rejectedResult(call, `desk_settings_write rejected: transcriptViewMode must be calm|normal|audit`);
                hPatch.transcriptViewMode = tMode;
            }
            const swr = optStr(patch, 'sendWhileRunning', 'send_while_running');
            if (swr !== undefined) {
                if (swr !== 'steer' && swr !== 'queue') return rejectedResult(call, `desk_settings_write rejected: sendWhileRunning must be steer|queue`);
                hPatch.sendWhileRunning = swr;
            }
            if (Object.keys(hPatch).length > 0) saveHarnessSettings(hPatch);

            const venue = optStr(patch, 'marketVenue', 'market_venue');
            if (venue !== undefined) {
                if (!isMarketVenue(venue)) return rejectedResult(call, `desk_settings_write rejected: invalid marketVenue "${venue}"`);
                setSelectedMarketVenue(venue, user);
            }
            const motion = optBool(patch, 'idleMotionEnabled', 'idle_motion_enabled');
            if (motion !== undefined) setIdleMotionEnabled(motion, user);
            const reduceMotion = optBool(patch, 'reduceMotion', 'reduce_motion');
            if (reduceMotion !== undefined) setIdleMotionEnabled(!reduceMotion, user);

            const pPatch: Partial<UserSettings> = {};
            const hybrid = optBool(patch, 'hybridIntelligence', 'hybrid_intelligence', 'isHybridIntelligenceEnabled');
            if (hybrid !== undefined) pPatch.isHybridIntelligenceEnabled = hybrid;
            if (Object.keys(pPatch).length > 0) await persistProfileSettingsPatch(user, pPatch);

            let alertTested: boolean | undefined;
            if (optBool(patch, 'testAlert', 'test_alert') === true || action === 'test_alert') alertTested = await testAlert();
            return { content: JSON.stringify({ ok: true, updated: 'analysis', ...(alertTested !== undefined ? { alertTested } : {}), ...(await readDeskSettingsSection('analysis', user)) }), pagingTail: '' };
        }
        case 'risk': {
            const hPatch: Partial<HarnessSettings> = {};
            const eq = optNum(patch, 'equityUsd', 'equity_usd'); if (eq !== undefined) hPatch.equityUsd = Math.max(0, eq);
            const rp = optNum(patch, 'riskPercent', 'risk_percent'); if (rp !== undefined) hPatch.riskPercent = rp;
            const ra = optNum(patch, 'riskAmountUsd', 'risk_amount_usd'); if (ra !== undefined) hPatch.riskAmountUsd = Math.max(0, ra);
            const lev = optNum(patch, 'defaultLeverage', 'default_leverage'); if (lev !== undefined) hPatch.defaultLeverage = lev;
            const edge = optNum(patch, 'minEdgeR', 'min_edge_r'); if (edge !== undefined) hPatch.minEdgeR = edge;
            const gp = optStr(patch, 'guardPreset', 'guard_preset');
            if (gp !== undefined) {
                if (gp !== 'default' && gp !== 'ftmo') return rejectedResult(call, 'desk_settings_write rejected: guardPreset must be "default" or "ftmo"');
                hPatch.guardPreset = gp;
            }
            const gdl = optNum(patch, 'guardDailyLossPct', 'guard_daily_loss_pct'); if (gdl !== undefined) hPatch.guardDailyLossPct = gdl;
            const gmt = optNum(patch, 'guardMaxTradesPerDay', 'guard_max_trades_per_day'); if (gmt !== undefined) hPatch.guardMaxTradesPerDay = gmt;
            const gpc = optNum(patch, 'guardPostLossCooldownMin', 'guard_post_loss_cooldown_min'); if (gpc !== undefined) hPatch.guardPostLossCooldownMin = gpc;
            const gsp = optNum(patch, 'guardStreakPause', 'guard_streak_pause'); if (gsp !== undefined) hPatch.guardStreakPause = gsp;
            const os = optStr(patch, 'outcomeSettlement', 'outcome_settlement');
            if (os !== undefined) {
                if (os !== 'shadow' && os !== 'confirm' && os !== 'automatic') return rejectedResult(call, 'desk_settings_write rejected: outcomeSettlement must be shadow|confirm|automatic');
                hPatch.outcomeSettlement = os;
            }
            const sm = optStr(patch, 'selfModificationMode', 'self_modification_mode');
            if (sm !== undefined) {
                if (!isBridge) return rejectedResult(call, 'desk_settings_write rejected: selfModificationMode requires full external agent access');
                if (sm !== 'off' && sm !== 'config') return rejectedResult(call, 'desk_settings_write rejected: selfModificationMode must be "off" or "config"');
                hPatch.selfModificationMode = sm;
            }
            const rc = optStr(patch, 'riskConstitution', 'risk_constitution');
            if (rc !== undefined) {
                if (!isBridge) return rejectedResult(call, 'desk_settings_write rejected: riskConstitution requires full external agent access');
                const err = checkPromptSafeText(rc);
                if (err) return rejectedResult(call, `desk_settings_write rejected: ${err}`);
                hPatch.riskConstitution = rc.slice(0, 1200);
            }
            if (Object.keys(hPatch).length > 0) saveHarnessSettings(hPatch);
            return { content: JSON.stringify({ ok: true, updated: 'risk', ...(await readDeskSettingsSection('risk', user)) }), pagingTail: '' };
        }
        case 'paper': {
            if (!isBridge) return rejectedResult(call, 'desk_settings_write rejected: paper broker configuration requires full external agent access');
            if (action !== 'update') {
                return rejectedResult(call, `desk_settings_write rejected: paper only supports action:"update" (paper account reset stays human-confirmed in Settings → Paper to preserve anti-reward-hacking ledger integrity)`);
            }
            const cfgPatch: Record<string, unknown> = {};
            for (const [k, aliases] of [['enabled', ['enabled']], ['allowAutonomousWatch', ['allowAutonomousWatch', 'allow_autonomous_watch']]] as Array<[string, string[]]>) {
                const v = optBool(patch, ...aliases); if (v !== undefined) cfgPatch[k] = v;
            }
            for (const [k, aliases] of [
                ['startingBalanceUsd', ['startingBalanceUsd', 'starting_balance_usd']], ['makerFeeBps', ['makerFeeBps', 'maker_fee_bps']],
                ['takerFeeBps', ['takerFeeBps', 'taker_fee_bps']], ['maxRiskPerTradePct', ['maxRiskPerTradePct', 'max_risk_per_trade_pct']],
                ['maxLeverage', ['maxLeverage', 'max_leverage']], ['maxConcurrentPositions', ['maxConcurrentPositions', 'max_concurrent_positions']],
                ['dailyDrawdownKillSwitchPct', ['dailyDrawdownKillSwitchPct', 'daily_drawdown_kill_switch_pct']],
            ] as Array<[string, string[]]>) {
                const v = optNum(patch, ...aliases); if (v !== undefined) cfgPatch[k] = v;
            }
            if (Object.keys(cfgPatch).length > 0) await updatePaperConfigForUser(cfgPatch, user);
            const hookSrc = rec(patch.preTradeHooks ?? patch.pre_trade_hooks ?? patch);
            const nextHooks = { ...getHarnessSettings().preTradeHooks };
            let hooksChanged = false;
            const bch = optBool(hookSrc, 'blockCorrelatedHeat', 'block_correlated_heat'); if (bch !== undefined) { nextHooks.blockCorrelatedHeat = bch; hooksChanged = true; }
            const mch = optNum(hookSrc, 'maxCorrelatedHeatPct', 'max_correlated_heat_pct'); if (mch !== undefined) { nextHooks.maxCorrelatedHeatPct = mch; hooksChanged = true; }
            const bcb = optBool(hookSrc, 'blockChopBreakout', 'block_chop_breakout'); if (bcb !== undefined) { nextHooks.blockChopBreakout = bcb; hooksChanged = true; }
            const bef = optBool(hookSrc, 'blockExtremeFunding', 'block_extreme_funding'); if (bef !== undefined) { nextHooks.blockExtremeFunding = bef; hooksChanged = true; }
            if (hooksChanged) saveHarnessSettings({ preTradeHooks: nextHooks });
            return { content: JSON.stringify({ ok: true, updated: 'paper', ...(await readDeskSettingsSection('paper', user)) }), pagingTail: '' };
        }
        case 'memory': {
            const gm = optBool(patch, 'globalMemoryEnabled', 'global_memory_enabled', 'isGlobalMemoryEnabled');
            if (gm !== undefined) await persistProfileSettingsPatch(user, { isGlobalMemoryEnabled: gm });
            const tl = optBool(patch, 'traderLearningEnabled', 'trader_learning_enabled');
            if (tl !== undefined) setTraderLearningEnabled(tl, user);
            const hPatch: Partial<HarnessSettings> = {};
            const sm = optBool(patch, 'sensitiveMemoryEnabled', 'sensitive_memory_enabled'); if (sm !== undefined) hPatch.sensitiveMemoryEnabled = sm;
            const br = optBool(patch, 'backgroundReviewEnabled', 'background_review_enabled'); if (br !== undefined) hPatch.backgroundReviewEnabled = br;
            const md = optBool(patch, 'memoryDreamEnabled', 'memory_dream_enabled'); if (md !== undefined) hPatch.memoryDreamEnabled = md;
            if (Object.keys(hPatch).length > 0) saveHarnessSettings(hPatch);
            return { content: JSON.stringify({ ok: true, updated: 'memory', ...(await readDeskSettingsSection('memory', user)) }), pagingTail: '' };
        }
        case 'journal': {
            const pPatch: Partial<UserSettings> = {};
            const asSum = optBool(patch, 'useAlgorithmicSummary', 'use_algorithmic_summary'); if (asSum !== undefined) pPatch.useAlgorithmicSummary = asSum;
            const asIns = optBool(patch, 'useAlgorithmicInsights', 'use_algorithmic_insights'); if (asIns !== undefined) pPatch.useAlgorithmicInsights = asIns;
            const scl = optNum(patch, 'summaryCharLimit', 'summary_char_limit'); if (scl !== undefined) pPatch.summaryCharLimit = Math.min(5000, Math.max(200, Math.round(scl)));
            if (Object.keys(pPatch).length > 0) await persistProfileSettingsPatch(user, pPatch);
            const rule = rec(patch.autoJournalRule ?? patch.auto_journal_rule);
            const coin = optStr(rule, 'coin') ?? optStr(patch, 'coin');
            const rawPol = (optStr(rule, 'policy') ?? optStr(patch, 'policy') ?? '').trim().toLowerCase();
            if (coin && rawPol) {
                const pol: AutoJournalPolicy | null = rawPol === 'always' ? 'always' : (rawPol === 'deny' || rawPol === 'never') ? 'deny' : rawPol === 'ask' ? 'ask' : null;
                if (!pol) return rejectedResult(call, `desk_settings_write rejected: autoJournalRule policy must be always|deny|ask (got "${rawPol}")`);
                setAutoJournalRule(coin, pol, user);
            }
            return { content: JSON.stringify({ ok: true, updated: 'journal', ...(await readDeskSettingsSection('journal', user)) }), pagingTail: '' };
        }
        case 'instructions': {
            const stored = await getUserProfile(user);
            const prevGeneral = [...(stored?.settings?.customInstructions?.general ?? [])];
            const pPatch: Partial<UserSettings> = {};
            const hasFrameworks = Array.isArray(patch.frameworks ?? patch.activeFrameworks);
            if (hasFrameworks) {
                const rawFw = (patch.frameworks ?? patch.activeFrameworks) as unknown[];
                pPatch.activeFrameworks = Array.from(new Set(rawFw.map(x => String(x ?? '').trim().slice(0, 40)).filter(Boolean))).slice(0, 12);
            }
            const hasInstrPayload = action === 'add' || action === 'toggle' || action === 'remove'
                || (action === 'update' && (optStr(patch, 'id') !== undefined || optStr(patch, 'content') !== undefined));
            if (hasInstrPayload) {
                if (action === 'remove' || action === 'toggle') {
                    const id = (optStr(patch, 'id') ?? '').trim();
                    if (!id || !prevGeneral.some(i => i.id === id)) return rejectedResult(call, `desk_settings_write rejected: instruction "${id}" not found`);
                    if (action === 'remove') pPatch.customInstructions = { general: prevGeneral.filter(i => i.id !== id) };
                    else {
                        const nextActive = optBool(patch, 'isActive', 'is_active');
                        pPatch.customInstructions = { general: prevGeneral.map(i => i.id === id ? { ...i, isActive: nextActive ?? !i.isActive } : i) };
                    }
                } else {
                    const id = (optStr(patch, 'id') ?? '').trim() || `instr-${Date.now().toString(36)}`;
                    const existing = prevGeneral.find(i => i.id === id);
                    const title = optStr(patch, 'title')?.trim().slice(0, 100) ?? existing?.title ?? 'Desk Rule';
                    const body = (optStr(patch, 'content') ?? existing?.content ?? '').trim().slice(0, 4000);
                    if (!body) return rejectedResult(call, 'desk_settings_write rejected: instructions content is required');
                    const err = checkPromptSafeText(`${title}\n${body}`);
                    if (err) return rejectedResult(call, `desk_settings_write rejected: ${err}`);
                    const entry: CustomInstruction = { id, title, content: body, isActive: optBool(patch, 'isActive', 'is_active') ?? existing?.isActive ?? true };
                    const idx = prevGeneral.findIndex(i => i.id === id);
                    if (idx >= 0) prevGeneral[idx] = entry; else prevGeneral.push(entry);
                    pPatch.customInstructions = { general: prevGeneral };
                }
            } else if (!hasFrameworks && action !== 'set_frameworks') {
                return rejectedResult(call, `desk_settings_write rejected: instructions requires frameworks or action add|update|toggle|remove`);
            }
            if (Object.keys(pPatch).length > 0) await persistProfileSettingsPatch(user, pPatch);
            return { content: JSON.stringify({ ok: true, updated: 'instructions', ...(await readDeskSettingsSection('instructions', user)) }), pagingTail: '' };
        }
        default:
            return runDeskSettingsEntityWrite({
                call, section, action, patch, user, isBridge,
                persistProfileSettings: persistProfileSettingsPatch,
            });
    }
}
