/**
 * useLearningHeartbeat — the learning loop's clock.
 *
 * The scheduled passes (weekly review, monthly report, memory hygiene) were
 * fired once each, from `useUserProfileLoader`'s profile load. That made them
 * BOOT passes: a trader who left the app open for a day got one sweep at open
 * and none after. What they maintain now is the journal digest, the month
 * report and the notebook review — no skill verdict among them, because a skill
 * is a document and nothing demotes one.
 *
 * This is wiring only, deliberately. Every sibling already owns its due-check
 * — `*IfDue` re-reads the stored timestamp and returns null when not due — so
 * the tick can fire unconditionally and a wasted tick costs four early returns.
 * The alternative, teaching the loop to keep its own schedule, is a second
 * clock that can only ever drift from the one the Health tab reports against.
 *
 * Two wake-ups, because one is not enough:
 *   - a 15-minute interval, for a session left in the foreground;
 *   - `visibilitychange` → visible, because a backgrounded tab has its timers
 *     clamped and a backgrounded mobile WebView may not run them at all, so
 *     coming back to the tab is the moment the loop is guaranteed a chance.
 *
 * The first tick is deliberately NOT on mount: `useUserProfileLoader` has
 * already run all four at boot. The due-checks would make a second pass a no-op
 * anyway, but the log lines would double, and a loop log that overstates how
 * often the loop ran is worse than no log.
 */

import { useEffect, useRef } from 'react';
import type { LoggedTrade } from '../types';
import { runWeeklyReviewIfDue } from '../services/learning/weeklyReview';
import { runMonthlyReportIfDue } from '../services/learning/monthlyReport';
import { migrateSkillLibrary } from '../services/learning/SkillFileService';
import { runHarnessOptimizationPass } from '../services/selfMod/harnessOptimization';
import { runMemoryOffloadIfDue } from '../services/learning/memoryOffload';
import { runDeskLearningPass } from '../services/learning/deskReview';
import { devLog } from '../utils/devLog';
// The trigger clock, hand-off tasks and candidate scan are STARTED here but
// not needed to paint the first frame. Their static imports pulled ~27 kB of
// trade machinery into the startup chunk (the CI entry-chunk ratchet caught
// it at 544 kB vs 520); each is now loaded when the heartbeat effect runs.


/** How often a foreground session wakes the loop. Frequent enough that a
 *  trader sees a stale-skill proposal inside the hour; rare enough that four
 *  early-returning due-checks are not worth minimising. */
const LEARNING_HEARTBEAT_MS = 15 * 60 * 1000;

export const useLearningHeartbeat = (activeUsername: string | null, trades: LoggedTrade[] = []): void => {
    // A ref rather than a dependency: the sweeps measure over the trade log as
    // it is NOW, and listing `trades` in the deps would tear down and restart
    // the 15-minute timer on every settled trade — so the tick would never come.
    const tradesRef = useRef<LoggedTrade[]>(trades);
    tradesRef.current = trades;

    useEffect(() => {
        if (!activeUsername) return;
        // Captured, not read from the closure of a changing value: a sweep that
        // started under one profile must finish under that profile.
        const username = activeUsername;

        // The trader's standing triggers and hand-off tasks run on their own
        // clocks (15s / 60s) while anything is armed; adopt this user's now.
        const triggerService = import('../services/trade/triggerService');
        const backgroundTasks = import('../services/trade/backgroundTasks');
        const signals = import('../services/signals/signalService');
        const selfMod = import('../services/selfMod/SelfModificationService');
        const memoryHygiene = import('../services/learning/memoryHygiene');
        void triggerService.then(m => m.startTriggerService(username))
            .catch(e => console.warn('[Triggers] start failed:', e instanceof Error ? e.message : e));
        void backgroundTasks.then(m => m.ensureTaskClock())
            .catch(e => console.warn('[Tasks] clock failed:', e instanceof Error ? e.message : e));

        // E4 (2026-11-03): one bounded ledger-settlement pass at boot. The
        // signal ledger used to settle only when Journal → Signals mounted, so
        // a trader who never opened it left every call unresolved even though
        // the tape had already graded it. Deterministic (no model call on a
        // timer — the resolver only), capped by MAX_SETTLE_PER_RUN, and the
        // pass's own 60s cooldown makes a double-fire with the feed's mount
        // pass free.
        void signals.then(m => m.settleDueSignals(username))
            .then(out => { if (out.resolved > 0) devLog('[SignalSettle] boot pass settled', out.resolved); })
            .catch(e => console.warn('[SignalSettle] boot pass failed:', e instanceof Error ? e.message : e));

        // The refusal shadow bookkeeping rides the same boot pass: blocked
        // emissions grade against the tape with the same resolver, oldest
        // first, capped lower than real signals. Nothing renders from it yet —
        // the feed reads the folded refusals directly.
        void signals.then(m => m.settleRefusedSignals(username))
            .then(out => { if (out.resolved > 0) devLog('[SignalSettle] refusal pass graded', out.resolved); })
            .catch(e => console.warn('[SignalSettle] refusal pass failed:', e instanceof Error ? e.message : e));

        // ONE-TIME FORMAT MIGRATION: pre-format skill files get their folder
        // path and lose the retired ledger face. Idempotent — a conforming
        // library logs nothing and writes nothing.
        void migrateSkillLibrary(username)
            .then(r => {
                if (r.migrated > 0) devLog(`[SkillFormat] migrated ${r.migrated}/${r.checked}`, r.changed);
                else if (r.remaining > 0) console.warn(`[SkillFormat] ${r.remaining}/${r.checked} skill files could not be read`);
            })
            .catch(e => console.warn('[SkillFormat] pass failed:', e instanceof Error ? e.message : e));

        // A self-change window is a promise about TIME, so it is checked on
        // time: at open (a window that closed while the app was shut) and on
        // every sweep (one that closes while it is open). Before this the
        // revert only ran when a trade closed, which made "reverts
        // automatically in 24h" a label rather than a behavior.
        const expireWindows = (): void => {
            void selfMod.then(m => m.expireSelfChanges(Date.now(), { username }))
                .then(rows => {
                    if (rows.length > 0) devLog('[SelfMod] window closed, reverted:', rows.map(r => r.target).join(', '));
                })
                .catch(e => console.warn('[SelfMod] expiry pass failed:', e instanceof Error ? e.message : e));
        };
        expireWindows();

        // Boot pass of the harness-optimization loop (Enhancement 3): the
        // due-check inside makes a boot call free when the 24h has not elapsed,
        // and a window that closed while the app was shut gets looked at now —
        // the same reasoning as the expiry pass above.
        void runHarnessOptimizationPass(username, tradesRef.current)
            .catch(e => console.warn('[HarnessOpt] boot pass failed:', e instanceof Error ? e.message : e));

        // Meta-RAM OFFLOAD boot pass: a session that CLOSED while the app was
        // shut gets its digest now, and signal resolutions that landed since
        // the last stamp fold into the per-coin schemas. The due-check inside
        // makes a boot call free when nothing is new.
        void runMemoryOffloadIfDue(username, tradesRef.current)
            .then(res => {
                if (res?.sessionKey) devLog('[MemoryOffload] session digested:', res.sessionKey, `(${res.digestCoins} coins)`);
            })
            .catch(e => console.warn('[MemoryOffload] boot pass failed:', e instanceof Error ? e.message : e));

        // O-51: the scheduled candidate scan + its 4h/24h grading. Deterministic
        // (screener + bestSetups + klines, no model call), skipped while autonomy
        // is Paused, and its own 4h clock makes a 15-minute sweep a cheap no-op.
        const candidateCycle = (): void => {
            void import('../services/signals/candidateLog')
                .then(m => m.runCandidateScanIfDue(username, tradesRef.current))
                .then(res => {
                    if (res.recorded > 0 || res.graded > 0) devLog(`[CandidateScan] recorded ${res.recorded}, graded ${res.graded}`);
                })
                .catch(e => console.warn('[CandidateScan] pass failed:', e instanceof Error ? e.message : e));
            // Skips are graded on the same clock: what taking each declined
            // setup would have made, once its 12h window has played out.
            void import('../services/learning/declineGrading')
                .then(m => m.gradeDueDeclines(username))
                .then(res => { if (res.graded > 0) devLog(`[DeclineGrading] graded ${res.graded} skip(s)`); })
                .catch(e => console.warn('[DeclineGrading] pass failed:', e instanceof Error ? e.message : e));
            // The desk's own learning: shadow rules graded on every pass
            // (deterministic), and the model-run daily/weekly review when due
            // and the autonomy budget allows a background call.
            void runDeskLearningPass(username)
                .then(res => {
                    for (const t of res.transitions) devLog(`[DeskRules] ${t.from} → ${t.to}: ${t.rule.situation} (${t.reason})`);
                    if (res.review) devLog(`[DeskReview] ${res.review.kind}: ${res.review.lessons} lesson(s), ${res.review.rules.length} rule(s) staged`);
                })
                .catch(e => console.warn('[DeskReview] pass failed:', e instanceof Error ? e.message : e));
        };
        candidateCycle();

        const sweep = (): void => {
            const log = tradesRef.current;
            expireWindows();
            candidateCycle();
            // Settle the desk's own calls on the clock too, not only at boot or
            // when the Signals feed mounts: in a long session an expired call
            // otherwise stayed ungraded until the next restart, and every reader
            // of the record (scorecard, calibration, failure episodes) lagged.
            void signals.then(m => m.settleDueSignals(username))
                .then(out => { if (out.resolved > 0) devLog('[SignalSettle] sweep settled', out.resolved); })
                // Then the refused ones, which take turns only while August runs:
                // at boot alone, two without prices would block the rest for good.
                .then(() => signals).then(m => m.settleRefusedSignals(username))
                .catch(e => console.warn('[SignalSettle] sweep failed:', e instanceof Error ? e.message : e));
            // Enhancement 3 (2026-11-18): the trader-gated harness-optimization
            // pass rides the same clock. It PROPOSES at most one revision (the
            // card lives in Journal → analytics); nothing applies without the
            // trader's tap, so firing it here is safe — the gate is the card.
            void runHarnessOptimizationPass(username, log)
                .then(res => {
                    if (res?.proposal?.status === 'pending') {
                        devLog('[HarnessOpt] proposal staged:', res.proposal.kind, '— awaiting the trader in Journal');
                    }
                })
                .catch(e => console.warn('[HarnessOpt] pass failed:', e instanceof Error ? e.message : e));
            // Meta-RAM OFFLOAD rides the same clock: signal-resolution fold +
            // the session-close digest when the UTC date rolls over. Nothing
            // here writes a prompt or a skill — only the notebook's own index
            // files, under the notebook write lock.
            void runMemoryOffloadIfDue(username, log)
                .then(res => {
                    if (res?.sessionKey) devLog('[MemoryOffload] session digested:', res.sessionKey, `(${res.digestCoins} coins)`);
                })
                .catch(e => console.warn('[MemoryOffload] pass failed:', e instanceof Error ? e.message : e));
            void runWeeklyReviewIfDue(username, log)
                .then(res => { if (res) devLog('[WeeklyReview] digest generated:', res.impulse.slice(0, 80)); })
                .catch(e => console.warn('[WeeklyReview] pass failed:', e instanceof Error ? e.message : e));
            void runMonthlyReportIfDue(username, log)
                .then(res => { if (res) devLog('[MonthlyReport] card generated for period ending', res.generatedAt.slice(0, 10)); })
                .catch(e => console.warn('[MonthlyReport] pass failed:', e instanceof Error ? e.message : e));
            void memoryHygiene.then(m => m.runMemoryHygieneIfDue(username, undefined, log))
                .catch(e => console.warn('[MemoryHygiene] pass failed:', e instanceof Error ? e.message : e));
        };

        const timer = window.setInterval(sweep, LEARNING_HEARTBEAT_MS);
        const onVisibility = (): void => {
            if (document.visibilityState === 'visible') sweep();
        };
        document.addEventListener('visibilitychange', onVisibility);

        return () => {
            void triggerService.then(m => m.stopTriggerService()).catch(() => { /* unloading */ });
            void backgroundTasks.then(m => m.stopTaskClock()).catch(() => { /* unloading */ });
            window.clearInterval(timer);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [activeUsername]);
};
