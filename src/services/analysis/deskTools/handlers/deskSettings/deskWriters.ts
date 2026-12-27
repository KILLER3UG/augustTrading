import { setAutoJournalRule, type AutoJournalPolicy } from '../../../../../utils/autoJournalRules';
import { getHarnessSettings, type HarnessSettings } from '../../../../../utils/harnessSettings';
import { setIdleMotionEnabled } from '../../../../desk/idleMotion';
import { testAlert } from '../../../../infrastructure/alertService';
import { setTraderLearningEnabled } from '../../../../learning/traderLearner';
import { isMarketVenue, setSelectedMarketVenue } from '../../../../market/ExchangeAdapterService';
import { updatePaperConfigForUser } from '../../../../paper/PaperBrokerService';
import { booleanField, numberField, objectFrom, pickFields, textField, type Patch } from './patchFields';
import { refuse, saveHarness, saveProfileSettings, sectionNow, type SettingsWriter } from './settingsChange';

/** Changes to the settings of the desk itself: analysis, risk, paper trading, memory and journal. */

/** The field when it is one of `allowed`, undefined when it was not given, and a refusal otherwise. */
const choice = <T extends string>(patch: Patch, name: string, allowed: readonly T[], refusal: string): T | undefined => {
    const value = textField(patch, name);
    if (value === undefined) return undefined;
    return allowed.find(option => option === value) ?? refuse(refusal);
};

const given = <T extends object>(settings: T): Partial<T> =>
    Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)) as Partial<T>;

export const writeAnalysis: SettingsWriter = async change => {
    const { patch, user, action } = change;
    saveHarness({
        ...pickFields(patch, {
            deskToolsEnabled: 'boolean',
            quantEngineEnabled: 'boolean',
            autoFoldTools: 'boolean',
            alertBanners: 'boolean',
            alertSound: 'boolean',
        }),
        ...given<Partial<HarnessSettings>>({
            responseEffort: choice(patch, 'responseEffort', ['fast', 'quality'], 'responseEffort must be "fast" or "quality"'),
            transcriptViewMode: choice(patch, 'transcriptViewMode', ['calm', 'normal', 'audit'], 'transcriptViewMode must be calm|normal|audit'),
            sendWhileRunning: choice(patch, 'sendWhileRunning', ['steer', 'queue'], 'sendWhileRunning must be steer|queue'),
        }),
    });

    const venue = textField(patch, 'marketVenue');
    if (venue !== undefined) {
        if (!isMarketVenue(venue)) return refuse(`invalid marketVenue "${venue}"`);
        setSelectedMarketVenue(venue, user);
    }
    const idleMotion = booleanField(patch, 'idleMotionEnabled');
    if (idleMotion !== undefined) setIdleMotionEnabled(idleMotion, user);
    const reduceMotion = booleanField(patch, 'reduceMotion');
    if (reduceMotion !== undefined) setIdleMotionEnabled(!reduceMotion, user);
    const hybrid = booleanField(patch, 'hybridIntelligence', 'isHybridIntelligenceEnabled');
    if (hybrid !== undefined) await saveProfileSettings(user, { isHybridIntelligenceEnabled: hybrid });

    const wantsTest = booleanField(patch, 'testAlert') === true || action === 'test_alert';
    return { ...(wantsTest ? { alertTested: await testAlert() } : {}), ...await sectionNow('analysis', change) };
};

/** Limits on real trades never get here: `whyTraderOnly` refuses them. */
export const writeRisk: SettingsWriter = async change => {
    const { patch } = change;
    saveHarness(given<Partial<HarnessSettings>>({
        outcomeSettlement: choice(patch, 'outcomeSettlement', ['shadow', 'confirm', 'automatic'], 'outcomeSettlement must be shadow|confirm|automatic'),
        selfModificationMode: choice(patch, 'selfModificationMode', ['off', 'config'], 'selfModificationMode must be "off" or "config"'),
    }));
    return sectionNow('risk', change);
};

export const writePaper: SettingsWriter = async change => {
    const { patch, user, action } = change;
    if (action !== 'update') {
        refuse('paper only supports action:"update" (paper account reset stays human-confirmed in Settings → Paper to preserve anti-reward-hacking ledger integrity)');
    }
    const limits = pickFields(patch, {
        enabled: 'boolean',
        allowAutonomousWatch: 'boolean',
        startingBalanceUsd: 'number',
        makerFeeBps: 'number',
        takerFeeBps: 'number',
        maxRiskPerTradePct: 'number',
        maxLeverage: 'number',
        maxConcurrentPositions: 'number',
        dailyDrawdownKillSwitchPct: 'number',
    });
    if (Object.keys(limits).length > 0) await updatePaperConfigForUser(limits, user);

    const checks = pickFields(objectFrom(patch.preTradeHooks ?? patch.pre_trade_hooks ?? patch), {
        blockCorrelatedHeat: 'boolean',
        maxCorrelatedHeatPct: 'number',
        blockChopBreakout: 'boolean',
        blockExtremeFunding: 'boolean',
    });
    if (Object.keys(checks).length > 0) saveHarness({ preTradeHooks: { ...getHarnessSettings().preTradeHooks, ...checks } });
    return sectionNow('paper', change);
};

export const writeMemory: SettingsWriter = async change => {
    const { patch, user } = change;
    const enabled = booleanField(patch, 'globalMemoryEnabled', 'isGlobalMemoryEnabled');
    if (enabled !== undefined) await saveProfileSettings(user, { isGlobalMemoryEnabled: enabled });
    const learning = booleanField(patch, 'traderLearningEnabled');
    if (learning !== undefined) setTraderLearningEnabled(learning, user);
    saveHarness(pickFields(patch, {
        sensitiveMemoryEnabled: 'boolean',
        backgroundReviewEnabled: 'boolean',
        memoryDreamEnabled: 'boolean',
    }));
    return sectionNow('memory', change);
};

const POLICIES = new Map<string, AutoJournalPolicy>([
    ['always', 'always'], ['ask', 'ask'], ['deny', 'deny'], ['never', 'deny'],
]);

export const writeJournal: SettingsWriter = async change => {
    const { patch, user } = change;
    const summaryLimit = numberField(patch, 'summaryCharLimit');
    await saveProfileSettings(user, {
        ...pickFields(patch, { useAlgorithmicSummary: 'boolean', useAlgorithmicInsights: 'boolean' }),
        ...(summaryLimit === undefined ? {} : { summaryCharLimit: Math.min(5000, Math.max(200, Math.round(summaryLimit))) }),
    });
    const rule = objectFrom(patch.autoJournalRule ?? patch.auto_journal_rule);
    const coin = textField(rule, 'coin') ?? textField(patch, 'coin');
    const policy = (textField(rule, 'policy') ?? textField(patch, 'policy') ?? '').trim().toLowerCase();
    if (coin && policy) {
        setAutoJournalRule(
            coin,
            POLICIES.get(policy) ?? refuse(`autoJournalRule policy must be always|deny|ask (got "${policy}")`),
            user,
        );
    }
    return sectionNow('journal', change);
};
