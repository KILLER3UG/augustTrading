import type { ChatMessage } from '../../../providers/GenericProviderService';
import type { SkillWriteReview } from '../../../learning/skills/writeSkill';
import { skillReviewFromTranscript } from '../handlers/memorySkillHandlers';
import type { DeskToolCall, DeskToolResult } from '../types';

export interface SkillsRead {
    /** The text of each skill read in this turn, kept because shortening the chat may drop it. */
    readonly bodies: ReadonlyMap<string, string>;
    /** Names in the order they were last read. */
    names: () => string[];
    latest: () => string | undefined;
    /** What the model has seen of the skill library. Writing a skill needs it. */
    review: () => SkillWriteReview;
    note: (results: DeskToolResult[], calls: DeskToolCall[]) => void;
}

/** Keeps track of the skills that the model has read, starting with those already in the chat. */
export function trackSkillsRead(
    messages: ChatMessage[],
    alreadyOpened: Array<{ slug: string; body: string; version?: string }>,
): SkillsRead {
    const seen = skillReviewFromTranscript(messages);
    let indexVersion = seen.indexVersion;
    const versions = new Map(seen.opened);
    const bodies = new Map<string, string>();
    const order: string[] = [];

    const add = (slug: string, body?: string, version?: string): void => {
        const name = slug.trim();
        if (!name) return;
        const at = order.indexOf(name);
        if (at >= 0) order.splice(at, 1);
        order.push(name);
        if (body !== undefined) {
            bodies.delete(name); // so that it moves to the end
            bodies.set(name, body);
        }
        if (version) versions.set(name, version);
    };
    for (const skill of alreadyOpened) {
        if (skill?.slug) add(skill.slug, skill.body, skill.version);
    }

    return {
        bodies,
        names: () => [...order],
        latest: () => order[order.length - 1],
        review: () => ({ indexVersion, opened: versions }),
        note(results, calls) {
            for (const r of results) {
                if (!r.ok) continue;
                if (r.skillIndexVersion) indexVersion = r.skillIndexVersion;
                if (r.skillRead) versions.set(r.skillRead.slug, r.skillRead.version);
            }
            for (const r of results) {
                if (!r.ok || !['skill_view', 'skill_reader', 'read_skill'].includes(r.name)) continue;
                const args = calls.find(c => c.id === r.toolCallId)?.arguments;
                const slug = r.skillRead?.slug ?? (typeof args?.skill === 'string' ? args.skill.trim() : '');
                // One of the skill's files is not the skill itself.
                const openedFile = typeof args?.file_path === 'string' && args.file_path.trim() !== '';
                if (slug && !openedFile) add(slug, r.content, r.skillRead?.version);
            }
        },
    };
}
