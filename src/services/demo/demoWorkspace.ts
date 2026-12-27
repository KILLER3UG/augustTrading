/**
 * demoWorkspace — the sample workspace of the PUBLIC WEB DEMO, and nothing else.
 *
 * A visitor has no model key, so the AI dock and the journal would open empty.
 * A build made with `VITE_DEMO_WORKSPACE=1` seeds one workspace that shows what
 * a turn and its settled rows look like. The desktop and Android builds never
 * set the flag, and `src/index.tsx` drops the import from them.
 *
 * NOTHING HERE MAY PASS FOR A RECORD. The text was written by hand, not by a
 * model, and the levels are round illustrative numbers. So the workspace, the
 * chat title, the answer's first line and every journal row say "Sample", and
 * every row is `simulated`, which keeps it out of the real performance stats.
 * No row is PENDING: a pending plan would arm the outcome autopilot against
 * the live tape.
 */
import { MessageRole, TradeOutcome, type Conversation, type LoggedTrade, type Message, type UserProfile } from '../../types';
import { defaultLeverage } from '../../utils/conversationUtils';
import { fmtRiskReward, plannedRiskReward } from '../../utils/riskReward';
import { getAllUsernames, overwriteUserProfile } from '../infrastructure/dbService';
import { writeActiveSessionCache } from '../trade/activeConversationPointer';
import { createSession, saveSessions } from '../trade/chatSessions';

export const DEMO_WORKSPACE_NAME = 'Sample workspace';
const DEMO_CONVERSATION_ID = 'conv-demo-sample';
const DEMO_CHAT_TITLE = 'Sample: BTC range reclaim';
const HOUR_MS = 3_600_000;

interface SamplePlan {
    coin: string;
    direction: 'Long' | 'Short';
    setup: string;
    entry: number;
    stop: number;
    target: number;
    probability: number;
    outcome: TradeOutcome.WIN | TradeOutcome.LOSS | TradeOutcome.ENTRY_NOT_HIT;
    hoursAgo: number;
    lesson: string;
}

const PLANS: readonly SamplePlan[] = [
    {
        coin: 'BTCUSDT', direction: 'Long', setup: 'range reclaim',
        entry: 100_000, stop: 99_000, target: 102_500, probability: 58,
        outcome: TradeOutcome.WIN, hoursAgo: 30,
        lesson: 'Waiting for the 15m close back inside the range kept the stop below a level that had already been tested.',
    },
    {
        coin: 'ETHUSDT', direction: 'Short', setup: 'failed breakout',
        entry: 4_000, stop: 4_060, target: 3_880, probability: 55,
        outcome: TradeOutcome.LOSS, hoursAgo: 54,
        lesson: 'The entry came before the breakout had failed. The next plan needs a close back under the level first.',
    },
    {
        coin: 'SOLUSDT', direction: 'Long', setup: 'pullback to support',
        entry: 200, stop: 195, target: 212, probability: 56,
        outcome: TradeOutcome.ENTRY_NOT_HIT, hoursAgo: 78,
        lesson: 'Price never reached the entry, so there is no result to grade. The plan expired instead of being chased.',
    },
];

/** The plan the sample chat explains; the sample chart draws the same levels. */
export const DEMO_CHART_PLAN: Readonly<Pick<SamplePlan, 'coin' | 'entry' | 'stop' | 'target'>> = PLANS[0];

const usd = (n: number): string => n.toLocaleString('en-US');

const ratioOf = (p: SamplePlan): number =>
    plannedRiskReward({ entry: p.entry, stopLoss: p.stop, takeProfits: [p.target] });

const realizedR = (p: SamplePlan): number | undefined => {
    if (p.outcome === TradeOutcome.WIN) return ratioOf(p);
    return p.outcome === TradeOutcome.LOSS ? -1 : undefined;
};

const sampleTrade = (p: SamplePlan, now: number): LoggedTrade => {
    const at = new Date(now - p.hoursAgo * HOUR_MS).toISOString();
    const settledAt = new Date(now - (p.hoursAgo - 6) * HOUR_MS).toISOString();
    return {
        id: `demo-${p.coin.toLowerCase()}`,
        source: 'manual',
        simulated: true,
        tradeType: 'swing',
        outcome: p.outcome,
        timestamp: at,
        decidedAt: at,
        outcomeResolvedAt: settledAt,
        resolutionSource: 'manual',
        leverage: 1,
        realizedR: realizedR(p),
        postMortem: `Sample note, written by hand for this demo. ${p.lesson}`,
        postMortemCreatedAt: settledAt,
        analysis: {
            coinName: p.coin,
            direction: p.direction,
            tradeType: 'swing',
            confidence: 'Medium',
            probability: p.probability,
            strategy: `Sample: ${p.setup}`,
            activeStrategies: [`Sample: ${p.setup}`],
            entryPoints: [{ description: p.setup, price: String(p.entry) }],
            stopLoss: String(p.stop),
            takeProfit: [{ price: String(p.target) }],
            rrRatio: ratioOf(p),
            marketConditions: {
                pattern: p.setup, candleBehavior: '', timeframeAlignment: '', rsi: '', macd: '', sentiment: '',
            },
            historicalCorrelation: '',
            createdAt: at,
            simulated: true,
        },
    };
};

/** Short on purpose. A chat opens at its END, so on a small screen the first
 *  line can be scrolled away: the last paragraph repeats the label. */
const SAMPLE_ANSWER = ((): string => {
    const plan = PLANS[0];
    return [
        '**Sample answer.** Written by hand. No AI model produced it, and the prices are example numbers.',
        `Price swept its range low and closed back above ${usd(plan.entry - 200)}, so the low is support again.`,
        [
            '| Plan | Level |',
            '|---|---|',
            `| Entry | ${usd(plan.entry)} |`,
            `| Stop, below the sweep | ${usd(plan.stop)} |`,
            `| Target, top of the range | ${usd(plan.target)} |`,
            `| Reward to risk | ${fmtRiskReward(ratioOf(plan), 1)} |`,
        ].join('\n'),
        `A 15m close below ${usd(plan.stop)} proves it wrong.`,
        'This was a sample. Finished sample trades are in Settings → Trade Log. For a real answer about this chart, connect your own model.',
    ].join('\n\n');
})();

/** The whole sample workspace. Pure, so the tests read exactly what is seeded. */
export const buildDemoProfile = (now: number): UserProfile => {
    const askedAt = now - PLANS[0].hoursAgo * HOUR_MS;
    const messages: Message[] = [
        {
            id: 'demo-ask', role: MessageRole.USER,
            text: 'Audit BTC 15m structure. Is there a trade here?',
            createdAt: new Date(askedAt - 60_000).toISOString(),
        },
        {
            id: 'demo-answer', role: MessageRole.AI,
            text: SAMPLE_ANSWER,
            createdAt: new Date(askedAt).toISOString(),
        },
    ];
    const conversation: Conversation = {
        id: DEMO_CONVERSATION_ID,
        timestamp: askedAt,
        title: DEMO_CHAT_TITLE,
        titleSource: 'user',
        messages,
        ocrModel: '',
        moderatorProviderId: '',
        moderatorModel: '',
        leverage: defaultLeverage(),
    };
    return {
        username: DEMO_WORKSPACE_NAME,
        conversations: [conversation],
        tradeLog: PLANS.map(p => sampleTrade(p, now)),
        tradeSummaries: [],
        finalTradeSummary: null,
        settings: { activeFrameworks: [] },
        lastActiveConversationId: DEMO_CONVERSATION_ID,
        createdAt: new Date(now).toISOString(),
    };
};

/** Seed a first-time visitor. A browser that already holds a workspace is left
 *  exactly as it is, so a visitor's own work is never overwritten. */
export const seedDemoWorkspace = async (): Promise<void> => {
    try {
        if ((await getAllUsernames()).length > 0) return;
        await overwriteUserProfile(buildDemoProfile(Date.now()));
        // Before the dock's own row: both chat keys are per active user.
        localStorage.setItem('last_active_user', DEMO_WORKSPACE_NAME);
        // The dock shows the conversation its active session is bound to. With
        // no session it opens a blank chat beside the sample.
        const session = {
            ...createSession(), title: DEMO_CHAT_TITLE, titleSource: 'user' as const,
            conversationId: DEMO_CONVERSATION_ID, symbol: PLANS[0].coin, interval: '15m',
        };
        saveSessions([session]);
        writeActiveSessionCache(session.id);
    } catch (error) {
        // The app still opens on its normal first-run screen.
        console.warn('[demo] the sample workspace could not be seeded:', error);
    }
};
