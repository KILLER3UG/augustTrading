/**
 * What August learned about its own tools rather than about trading, such as a thinking setting that a provider rejects.
 * `harnessLessonProbe` and the chat write the lessons, and Settings lists them. A provider with a failed setting no longer
 * gets it. No prompt shows these lessons to the model.
 */

import { registerWireRoutePins } from '../providers/reasoningControls';

type HarnessLessonKind = 'fabrication' | 'wire' | 'injection' | 'budget';

/** The ability a lesson is about. */
type CapabilityClass =
    | 'thinkingDefault'    // thinks unless told not to
    | 'thinkingOptIn'      // thinks only when asked
    | 'wireReasoningEffort' // takes a thinking effort
    | 'jsonMode'
    | 'vision'
    | 'skillGuidance';     // a memory or skill that the trader flagged as wrong

export interface HarnessLesson {
    id: string;
    kind: HarnessLessonKind;
    scope: CapabilityClass;
    /** The endpoint that showed it. */
    provider?: string;
    /** What went wrong. `registerWireRoutePins` below looks for `route=<name>` in it. */
    pattern: string;
    /** One sentence that says what to do. */
    lesson: string;
    /** The test that showed it, as `probe:<provider>:<time>`. */
    evidenceId: string;
    at: string;
}

const STORAGE_KEY = 'august_harness_lessons_v1';
const MAX_LESSONS = 200;

let lessons: HarnessLesson[] | null = null;

const load = (): HarnessLesson[] => {
    if (lessons === null) {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            const parsed = raw ? (JSON.parse(raw) as HarnessLesson[]) : [];
            lessons = Array.isArray(parsed) ? parsed : [];
        } catch {
            lessons = [];
        }
    }
    return lessons;
};

const persist = (store: HarnessLesson[]): void => {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch (e) {
        console.warn('[HarnessLessons] persist failed:', e);
    }
};

/** Newest first. */
export const listHarnessLessons = (): HarnessLesson[] =>
    [...load()].sort((a, b) => (a.at < b.at ? 1 : -1));

/** The same pattern again refreshes the old lesson, so the list holds each one once. */
export const recordHarnessLesson = (lesson: Omit<HarnessLesson, 'id' | 'at'>): HarnessLesson => {
    const store = load();
    const existing = store.find(l =>
        l.scope === lesson.scope && l.kind === lesson.kind && l.pattern === lesson.pattern
    );
    const now = new Date().toISOString();
    if (existing) {
        existing.at = now;
        existing.evidenceId = lesson.evidenceId;
        existing.lesson = lesson.lesson;
        if (lesson.provider) existing.provider = lesson.provider;
    } else {
        const entry: HarnessLesson = {
            ...lesson,
            id: `hl_${now}_${Math.random().toString(36).slice(2, 8)}`,
            at: now,
        };
        store.unshift(entry);
        if (store.length > MAX_LESSONS) store.length = MAX_LESSONS;
    }
    persist(store);
    return existing ?? store[0];
};

export const clearHarnessLesson = (id: string): void => {
    const store = load();
    const idx = store.findIndex(l => l.id === id);
    if (idx >= 0) {
        store.splice(idx, 1);
        persist(store);
    }
};

/** A provider whose test failed with a thinking setting does not get that setting again until a new test passes. */
registerWireRoutePins((route, providerId) =>
    route !== 'none' && load().some(l =>
        l.kind === 'wire'
        && l.provider === providerId
        && l.pattern.toLowerCase().includes(`route=${route}`.toLowerCase())
    ));
