/**
 * harnessLessons — the harness's own lesson store (P7).
 *
 * The skills store learns TRADING beliefs (what setups to repeat/avoid);
 * this store learns HARNESS beliefs — which wire shapes, prompt patterns
 * and budget knobs actually work on the providers the user runs. Written
 * by the wire audit and the known-answer probes (`harnessLessonProbe` ›
 * `probeAndLearn`, wired to the provider manager's probe button).
 *
 * READERS, measured, not remembered (E-57): exactly two. The wire-audit pin
 * checker below (`registerWireRoutePins`) — a live read, the reason this store
 * is not dead — and `components/settings/HarnessLessonsBrowser.tsx`, which is a
 * HUMAN surface. There is NO prompt reader: the block that used to feed the
 * ensemble's arbiter (`formatHarnessNotesBlock`) and the class-scoped accessor
 * that only its tests called (`lessonsForClass`) are deleted here, because a
 * store that advertises a reader it does not have is the same lie as an inert
 * button. Do not re-add a prompt injection without an owner ruling on what the
 * seat can DO with a wire lesson.
 *
 * Capability-class doctrine (2026-08-29): lessons key on CAPABILITY CLASSES
 * (thinkingDefault / wire format / jsonMode / vision), NEVER on provider
 * identity — any model can run on the harness. `provider` on a lesson is
 * evidence provenance only (which endpoint demonstrated it), not scope.
 * A wire lesson can pin a class to thinking-off until a re-probe clears it.
 */

import { registerWireRoutePins } from '../providers/reasoningControls';

// ─── Lesson shape ────────────────────────────────────────────────────────────

type HarnessLessonKind = 'fabrication' | 'wire' | 'injection' | 'budget';

/** The capability class a lesson applies to — scope, not provenance. */
type CapabilityClass =
    | 'thinkingDefault'    // model thinks by default unless told not to
    | 'thinkingOptIn'      // model thinks only when asked
    | 'wireReasoningEffort' // chat_completions reasoning_effort knob
    | 'jsonMode'
    | 'vision'
    // Skill-guidance injections (the notebook's learned beliefs): negative
    // evidence recorded from the chat surface, e.g. a flagged citation.
    | 'skillGuidance';

export interface HarnessLesson {
    id: string;
    kind: HarnessLessonKind;
    /** Capability class this lesson scopes to. */
    scope: CapabilityClass;
    /** Evidence provenance only — never the lesson's scope. */
    provider?: string;
    /** The pattern that triggered the lesson (e.g. 'grok-*-fast rejects reasoning_effort'). */
    pattern: string;
    /** One-sentence actionable statement. */
    lesson: string;
    /** Deep link to the evidence (runStats audit line, probe result). */
    evidenceId: string;
    /** When the lesson was recorded. */
    at: string;
}

// ─── Store chassis (in-memory + localStorage persistence) ─────────────────────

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

/** All lessons, newest first. */
export const listHarnessLessons = (): HarnessLesson[] =>
    [...load()].sort((a, b) => (a.at < b.at ? 1 : -1));

/**
 * Record a lesson. Re-recording the same pattern (matched by scope+kind+pattern)
 * refreshes its timestamp instead of duplicating — the store tracks beliefs,
 * not an event log.
 */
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

/** Remove one lesson (re-probe cleared the belief / user override). */
export const clearHarnessLesson = (id: string): void => {
    const store = load();
    const idx = store.findIndex(l => l.id === id);
    if (idx >= 0) {
        store.splice(idx, 1);
        persist(store);
    }
};

// ─── Wire-lesson read path (consumed by reasoningControls callers) ───────────

/**
 * Harness-lesson read path into reasoningControls: a provider whose probe FAILED while a
 * knob was sent gets its route pinned off (the store keeps the lesson until
 * a re-probe clears it). The provider id here narrows a CAPABILITY-CLASS
 * lesson to the endpoints that demonstrated the failure — the lesson's scope
 * stays the class, the pin's scope is the evidence provider.
 */
registerWireRoutePins((route, providerId) =>
    route !== 'none' && load().some(l =>
        l.kind === 'wire'
        && l.provider === providerId
        && l.pattern.toLowerCase().includes(`route=${route}`.toLowerCase())
    ));
