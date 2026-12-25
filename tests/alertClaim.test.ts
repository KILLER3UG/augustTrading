import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ALERT_NOT_SET_PREFIX, alertClaimNotice, claimedAlerts, type ArmedAlert } from '../src/services/trade/alertClaim';
import { isHarnessNoticeLine } from '../src/utils/turnStatus';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

const real: ArmedAlert = { symbol: 'BTCUSDT', side: 'below', price: 49397 };
const notice = (answer: string, alerts: ArmedAlert[] = [real], interrupted = false): string | null =>
    alertClaimNotice({ answer, alerts, interrupted });
const levels = (answer: string): string[] => claimedAlerts(answer).map(c => `${c.side} ${c.price}`);

// The two real answers of 2026-12-25; neither turn called an alert tool.
const FIRST = "**Armed:** I'm adding BTCUSDT **below 49,950** to catch the retest-or-sweep decision. Still armed from before: **below 49,397** [w-my2oux3u-ows7] (expires 03:48 PHT).";
const SECOND = '**Armed:** BTCUSDT **below 49,800** (note: "retest of the broken 49,950 level going deeper: if it holds above 49,640 the retest long is live, if it breaks the failed-breakout short re-arms"), in addition to the existing **below 49,397** [w-my2oux3u-ows7] (expires 03:48 PHT). I did not arm anything at 49,950 itself.';
// The next answer that day, where every alert was really set.
const HONEST = '**Armed:** below **49,644** [w-my2pg5by-mf6h] and above **50,310** [w-my2pg5cd-exhl], both expiring 04:04 PHT, plus the existing below **49,397** [w-my2oux3u-ows7] (expires 03:48 PHT).';

test('an alert the answer only claims is named, and a real one beside it is not', () => {
    const first = notice(FIRST);
    assert.ok(first?.startsWith(ALERT_NOT_SET_PREFIX));
    assert.match(first ?? '', /below 49,950/);
    assert.doesNotMatch(first ?? '', /49,397/);
    assert.match(notice(SECOND) ?? '', /BTC below 49,800/);
    assert.doesNotMatch(notice(SECOND) ?? '', /49,640|49,950|49,397/);
    assert.ok(isHarnessNoticeLine(first ?? ''), 'the row reads it as a harness notice');
    assert.equal(notice(SECOND, [real], true), null, 'a stopped turn stays silent');
});

test('every alert in an honest list is read and matched', () => {
    assert.deepEqual(levels(HONEST), ['below 49644', 'above 50310']);
    const all: ArmedAlert[] = [real, { symbol: 'BTCUSDT', side: 'below', price: 49644 }, { symbol: 'BTCUSDT', side: 'above', price: 50310 }];
    assert.equal(notice(HONEST, all), null);
    assert.match(notice(HONEST, [real, all[1]]) ?? '', /above 50,310/);
});

test('the coin and the side must match, not only the price', () => {
    const eth: ArmedAlert[] = [{ symbol: 'ETHUSDT', side: 'above', price: 2000 }];
    assert.match(notice('Armed: SOLUSDT above 2,000.', eth) ?? '', /SOL above 2,000/);
    assert.match(notice('Armed: ETHUSDT below 2,000.', eth) ?? '', /ETH below 2,000/);
    assert.equal(notice('Armed: ETHUSDT above 2,000.', eth), null);
    const both: ArmedAlert[] = [...eth, { symbol: 'BTCUSDT', side: 'below', price: 49800 }];
    assert.equal(notice('Armed: BTCUSDT below 49,800 and ETHUSDT above 2,000.', both), null);
    assert.equal(notice('Armed: BTCUSDT below 49,800, then ETH above 2,000.', both), null);
});

test('clocks and other prices beside a real alert are not read as alerts', () => {
    const armed: ArmedAlert[] = [{ symbol: 'BTCUSDT', side: 'below', price: 49800 }];
    for (const answer of [
        'Armed: BTCUSDT below 49,800, expires at 16:20 PHT.',
        'Alert set at 16:20 PHT: BTCUSDT below 49,800.',
        'Armed: BTCUSDT below 49,800, with price at 50,061 now.',
        'Armed: BTCUSDT below 49,800, just above 49,640 support.',
        'Armed: BTCUSDT below 49,800, price is still above 50,000.',
    ]) assert.equal(notice(answer, armed), null, answer);
});

test('offers, advice, denials, conditions, plans and finished alerts are not claims', () => {
    for (const answer of [
        'Want me to keep one armed below 49,800?',
        'I have an idea: armed below 49,800, yes or no?',
        'I have not armed anything below 49,800.',
        "I haven't armed a watch below 49,800.",
        'Nothing is armed below 49,800.',
        'Once armed, a break below 49,800 pings you.',
        'The short is re-armed below 49,950.',
        'The short is armed only on a 1h close below 49,950.',
        'Price is below 49,800 and sellers are armed with size.',
        'I recommend setting an alert below 49,800.',
        'Set an alert below 49,800 yourself from the chart.',
        'I cancelled the alert armed below 49,800.',
        'The alert armed below 49,800 has fired.',
        'Your plan is armed: short entry above 50,200.',
        'The short setup is armed below 49,800.',
        'The retest long is armed above 50,200.',
        'Your watch armed below 49,800 just printed at 49,790.',
        'The alert armed below 49,800 was hit.',
        'The alert armed below 49,800 went off.',
    ]) assert.deepEqual(levels(answer), [], answer);
});

test('other wordings of the same claim are read', () => {
    for (const [answer, want] of [
        ["I've set an alert for BTC above $50,304.5.", ['above 50304.5']],
        ['Watch armed: ZECUSDT below 0.0425', ['below 0.0425']],
        ['Alert set: BTC below $49,800.', ['below 49800']],
        ['Armed: below `49,800`', ['below 49800']],
        ['Armed: below ~49,800', ['below 49800']],
        ['No position open, but I armed BTCUSDT below 49,800', ['below 49800']],
        ['Armed: below 49,800 and above 50,500', ['below 49800', 'above 50500']],
        ['**Armed:**\n- BTCUSDT below 49,800\n- BTCUSDT above 50,500\n\nLevels to act on\n- Long above 51,000', ['below 49800', 'above 50500']],
    ] as [string, string[]][]) assert.deepEqual(levels(answer), want, answer);
});

test('the turn check reads the alerts August is really watching, even one that fires mid-turn', async () => {
    const { storage } = installStorageShim({ initial: [['last_active_user', 'alert-claim-probe']], session: true });
    installWindowShim({ localStorage: storage });
    installDocumentShim();
    const watchService = await import('../src/services/trade/watchService');
    const { startAlertClaimCheck } = await import('../src/services/trade/alertClaimCheck');
    const turn = { answer: 'Armed: BTCUSDT below 49,800.', interrupted: false };
    const arm = (): void => {
        const now = Date.now();
        watchService.arm({ id: 'w-test', kind: 'price', symbol: 'BTCUSDT', condition: 'below', price: 49800, note: '', createdAt: now, expiresAt: now + 60_000 }, 50000);
    };
    watchService.__resetForTests();
    try {
        assert.match(await startAlertClaimCheck().settle(turn) ?? '', /below 49,800/);
        const during = startAlertClaimCheck();
        arm();
        assert.equal(await during.settle(turn), null, 'armed by the end of the turn');
        const started = startAlertClaimCheck();
        watchService.cancel('w-test');
        assert.equal(await started.settle(turn), null, 'armed when the turn started');
        const between = startAlertClaimCheck();
        arm();
        between.look();
        watchService.cancel('w-test');
        assert.equal(await between.settle(turn), null, 'armed at a tool call, gone by the end');
        assert.match(await startAlertClaimCheck().settle(turn) ?? '', /below 49,800/, 'a cancelled alert is not remembered');
        arm();
        watchService.tick('BTCUSDT', 49790);
        assert.equal(watchService.list().length, 0, 'it fired');
        assert.equal(await startAlertClaimCheck().settle(turn), null, 'the turn a fired alert wakes may still name it');
    } finally { watchService.__resetForTests(); }
});
