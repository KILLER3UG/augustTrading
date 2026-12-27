/**
 * Starts the regular learning work: reviews, reports, clean-up, checking old signals. It runs when the app opens, every
 * 15 minutes, and when the tab becomes visible again, because timers slow down in the background. Each piece of work
 * knows itself whether it is due, so a call too many costs nothing.
 */

import { useEffect, useRef } from 'react';
import type { LoggedTrade } from '../types';
import { runWeeklyReviewIfDue } from '../services/learning/periodReviews/weeklyReview';
import { runMonthlyReportIfDue } from '../services/learning/periodReviews/monthlyReport';
import { migrateSkillLibrary } from '../services/learning/skills/migrateSkills';
import { runHarnessOptimizationPass } from '../services/selfMod/harnessOptimization';
import { runMemoryOffloadIfDue } from '../services/learning/memoryOffload';
import { runDeskLearningPass } from '../services/learning/deskReview/runDeskLearning';
import { devLog } from '../utils/devLog';
// Loaded only when needed, to keep the start of the app small.

const LEARNING_HEARTBEAT_MS = 15 * 60 * 1000;

export const useLearningHeartbeat = (activeUsername: string | null, trades: LoggedTrade[] = []): void => {
    // A ref: as a dependency, every closed trade would start the 15 minutes again.
    const tradesRef = useRef<LoggedTrade[]>(trades);
    tradesRef.current = trades;

    useEffect(() => {
        if (!activeUsername) return;
        // Fixed at the start, so that work begun for one trader ends for the same one.
        const username = activeUsername;

        // Triggers and background tasks have their own clocks. Load this trader's.
        const triggerService = import('../services/trade/triggerService');
        const backgroundTasks = import('../services/trade/backgroundTasks');
        const signals = import('../services/signals/settleSignals');
        const selfMod = import('../services/selfMod/SelfModificationService');
        const memoryHygiene = import('../services/learning/memoryHygiene');
        void triggerService.then(m => m.startTriggerService(username))
            .catch(e => console.warn('[Triggers] start failed:', e instanceof Error ? e.message : e));
        void backgroundTasks.then(m => m.ensureTaskClock())
            .catch(e => console.warn('[Tasks] clock failed:', e instanceof Error ? e.message : e));

        // Grade a few signals at start, so this doesn't depend on the trader opening the signal list. No model is called.
        void signals.then(m => m.settleDueSignals(username))
            .then(out => { if (out.resolved > 0) devLog('[SignalSettle] boot pass settled', out.resolved); })
            .catch(e => console.warn('[SignalSettle] boot pass failed:', e instanceof Error ? e.message : e));

        void signals.then(m => m.settleRefusedSignals(username))
            .then(out => { if (out.resolved > 0) devLog('[SignalSettle] refusal pass graded', out.resolved); })
            .catch(e => console.warn('[SignalSettle] refusal pass failed:', e instanceof Error ? e.message : e));

        // Brings older skill files into the present format. Does nothing when they already are.
        void migrateSkillLibrary(username)
            .then(r => {
                if (r.migrated > 0) devLog(`[SkillFormat] migrated ${r.migrated}/${r.checked}`, r.changed);
                else if (r.remaining > 0) console.warn(`[SkillFormat] ${r.remaining}/${r.checked} skill files could not be read`);
            })
            .catch(e => console.warn('[SkillFormat] pass failed:', e instanceof Error ? e.message : e));

        // Changes with an end time are taken back in time, also when it passed while the app was closed.
        const expireWindows = (): void => {
            void selfMod.then(m => m.expireSelfChanges(Date.now(), { username }))
                .then(rows => {
                    if (rows.length > 0) devLog('[SelfMod] window closed, reverted:', rows.map(r => r.target).join(', '));
                })
                .catch(e => console.warn('[SelfMod] expiry pass failed:', e instanceof Error ? e.message : e));
        };
        expireWindows();

        // Looks at the prompt improvement, if 24 hours have passed.
        void runHarnessOptimizationPass(username, tradesRef.current)
            .catch(e => console.warn('[HarnessOpt] boot pass failed:', e instanceof Error ? e.message : e));

        // Writes the summary of a session that ended while the app was closed, and adds new signal results to the notes
        // per coin.
        void runMemoryOffloadIfDue(username, tradesRef.current)
            .then(res => {
                if (res?.sessionKey) devLog('[MemoryOffload] session digested:', res.sessionKey, `(${res.digestCoins} coins)`);
            })
            .catch(e => console.warn('[MemoryOffload] boot pass failed:', e instanceof Error ? e.message : e));

        // Looks for setups and grades the earlier ones, without a model. Every 4 hours, and not while the autonomy is
        // paused.
        const candidateCycle = (): void => {
            void import('../services/signals/candidateLog')
                .then(m => m.runCandidateScanIfDue(username, tradesRef.current))
                .then(res => {
                    if (res.recorded > 0 || res.graded > 0) devLog(`[CandidateScan] recorded ${res.recorded}, graded ${res.graded}`);
                })
                .catch(e => console.warn('[CandidateScan] pass failed:', e instanceof Error ? e.message : e));
            // What the declined setups would have made, after 12 hours.
            void import('../services/learning/declineGrading')
                .then(m => m.gradeDueDeclines(username))
                .then(res => { if (res.graded > 0) devLog(`[DeclineGrading] graded ${res.graded} skip(s)`); })
                .catch(e => console.warn('[DeclineGrading] pass failed:', e instanceof Error ? e.message : e));
            // The desk's own learning: checks its trial rules, and has a model review the day or week when due and
            // allowed.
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
            // Checks the desk's signals, so that none stays open until the next start.
            void signals.then(m => m.settleDueSignals(username))
                .then(out => { if (out.resolved > 0) devLog('[SignalSettle] sweep settled', out.resolved); })
                // Then the refused ones. A few at a time, so two without prices must not hold up the rest.
                .then(() => signals).then(m => m.settleRefusedSignals(username))
                .catch(e => console.warn('[SignalSettle] sweep failed:', e instanceof Error ? e.message : e));
            // Proposes at most one improved prompt, as a card in the journal. Nothing changes without the trader.
            void runHarnessOptimizationPass(username, log)
                .then(res => {
                    if (res?.proposal?.status === 'pending') {
                        devLog('[HarnessOpt] proposal staged:', res.proposal.kind, '— awaiting the trader in Journal');
                    }
                })
                .catch(e => console.warn('[HarnessOpt] pass failed:', e instanceof Error ? e.message : e));
            // Adds signal results to the notes, and writes the day's summary when the UTC day changes.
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
            void memoryHygiene.then(m => m.runMemoryHygieneIfDue(username))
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
