/**
 * The background tidy-up of what August remembers about the trader. The model may suggest removing or sharpening
 * a few facts; each change is checked here and can be undone from the activity feed.
 */
import { appendAutonomyRecord } from '../trade/autonomyLedger';
import { noteProviderError, recordCall, type BackgroundSeat } from '../trade/autonomySettings';
import { getProfileMemory, listProfileMemories } from './facts/readFacts';
import { forgetProfileMemory, updateProfileMemory } from './facts/writeFacts';

const MAX_CHANGES = 3;
const MAX_FACTS_SHOWN = 40;

const INSTRUCTIONS = [
    'You maintain the trader\'s durable fact store. Below is the fact index (slug (kind): description :: body-head).',
    `Return ONLY a JSON array of at most ${MAX_CHANGES} ops:`,
    '[{"op":"forget","slug":"...","reason":"..."}] or [{"op":"update","slug":"...","description":"...","body":"..."}]',
    'Only propose a merge-like update that genuinely deduplicates or sharpens an existing fact; never invent a new fact; never touch risk limits or numbers of record.',
    '',
].join('\n');

/** The facts as the model sees them. Private ones are left out. */
const factIndex = (username: string): string => {
    const facts = listProfileMemories(username).filter(e => !e.sensitive);
    return facts.slice(0, MAX_FACTS_SHOWN)
        .map(e => `- ${e.slug} (${e.kind}): ${e.description} :: ${e.body.slice(0, 160).replace(/\s+/g, ' ')}`)
        .join('\n');
};

/** Applies one suggestion. Returns what was done, or null when it was not usable. */
const applyChange = (change: Record<string, unknown>, username: string): string | null => {
    const slug = typeof change.slug === 'string' ? change.slug : '';
    const before = slug ? getProfileMemory(slug, username) : undefined;
    if (!before || before.sensitive) return null;
    const { title, description, kind, body, version } = before;
    if (change.op === 'forget' && typeof change.reason === 'string') {
        if (!forgetProfileMemory(slug, username, 'model').gone) return null;
        appendAutonomyRecord({
            subsystem: 'memory',
            summary: `Maintenance pruned "${slug}": ${change.reason.slice(0, 120)}`,
            undo: { kind: 'memory-restore', entry: { slug: before.slug, title, description, kind, body } },
        }, username);
        return `Pruned "${slug}".`;
    }
    if (change.op === 'update' && typeof change.body === 'string' && typeof change.description === 'string') {
        const saved = updateProfileMemory({
            slug,
            mode: 'replace',
            body: change.body.slice(0, 1000),
            description: change.description.slice(0, 160),
            ifVersion: version ?? 1,
        }, username);
        if (!saved.ok) return null;
        appendAutonomyRecord({
            subsystem: 'memory',
            summary: `Maintenance sharpened "${slug}".`,
            undo: { kind: 'memory-update', slug, previous: { description, body, title, version } },
        }, username);
        return `Sharpened "${slug}".`;
    }
    return null;
};

/** One tidy-up. Returns a line for each thing it did. The caller checks that memory is switched on. */
export const tidyProfileMemory = async (seat: BackgroundSeat, username: string, now: number): Promise<string[]> => {
    const index = factIndex(username);
    if (!index.trim()) return [];
    const done: string[] = [];
    try {
        const raw = await seat.complete(
            `${INSTRUCTIONS}\n${index}`,
            'You are a conservative memory curator for a trading desk. Refuse (return []) when nothing is clearly redundant.',
            { maxTokens: 500, temperature: 0.1 },
        );
        await recordCall(username, now);
        const json = raw.match(/\[[\s\S]*\]/);
        const changes = json ? JSON.parse(json[0]) as Array<Record<string, unknown>> : [];
        for (const change of changes.slice(0, MAX_CHANGES)) {
            const note = applyChange(change, username);
            if (note) done.push(note);
        }
        return done.length > 0 ? done : ['Memory maintenance: nothing clearly redundant.'];
    } catch {
        noteProviderError();
        return [...done, 'Memory maintenance turn failed; nothing written.'];
    }
};
