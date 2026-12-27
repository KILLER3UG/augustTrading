/** The `recall` tool: the model asks for a topic, such as "BTC long", and gets what August remembers about it. */

import type { LoggedTrade } from '../../../types';
import { clipNote } from '../../../utils/harnessMarks';
import { isHiddenNote } from '../hiddenNote';
import { searchNotebookNotes } from '../notebook/modelNotes';
import { getMemoryFiles } from '../notebook/notebookState';
import { isSkillFile } from '../skills/skillFiles';
import { lastEditedNote, rankedMatchedSkills, skillIndexLine } from './matchSkills';
import { marketSchemaBlock, recurringMistakeBlock, similarTradesBlock } from './memoryBlocks';
import type { MemoryRetrievalQuery } from './memoryQuery';

/** The best skill is returned in full, and up to two more as one line each. */
const MAX_SKILLS = 3;
const NOTE_MAX_CHARS = 4_000;
/** Must stay above `NOTE_MAX_CHARS`, so a whole note fits together with the rest. */
const RESULT_MAX_CHARS = 6_000;

/** Reads "BTC long" or "ETH short sweep" as a setup. */
const queryFromTopic = (topic: string): MemoryRetrievalQuery => {
    const words = topic.toLowerCase().split(/\s+/);
    return {
        coin: words.find(w => w !== 'long' && w !== 'short' && w.length >= 2)?.toUpperCase(),
        direction: words.includes('long') ? 'Long' : words.includes('short') ? 'Short' : undefined,
    };
};

const plainName = (name: string): string =>
    name.toLowerCase().replace(/\.md$/, '').replace(/[\s_-]+/g, ' ').trim();

/** The note with this name, in full. The prompt lists note names, so the model can ask for one. */
const namedNote = (topic: string): string => {
    const key = plainName(topic);
    const note = getMemoryFiles().files.find(f => {
        if (f.enabled === false || isSkillFile(f)) return false;
        if (!f.content.trim() || isHiddenNote(f.content)) return false;
        const name = plainName(f.name);
        return !!key && (name === key || (key.length >= 4 && (name.includes(key) || key.includes(name))));
    });
    if (!note) return '';
    const body = note.content.trim();
    if (body.length <= NOTE_MAX_CHARS) return `NOTE ${note.name}:\n${body}`;
    return `NOTE ${note.name}:\n${body.slice(0, NOTE_MAX_CHARS)}\n${clipNote({
        source: `notebook note "${note.name}"`,
        kept: NOTE_MAX_CHARS,
        total: body.length,
        guidance: 'ask for a narrower part of this note rather than assuming the rest',
    })}`;
};

/** Fills in ${SYMBOL}, ${REGIME} and ${DIRECTION}, which a skill's text may contain. */
const fillPlaceholders = (text: string, query: MemoryRetrievalQuery): string => text
    .replace(/\$\{SYMBOL\}/g, (query.coin ?? 'this coin').toUpperCase())
    .replace(/\$\{REGIME\}/g, query.regime || 'the current regime')
    .replace(/\$\{DIRECTION\}/g, query.direction ?? 'either direction');

const withoutPath = (block: string): string => block.replace(/^\[[^\]]+\]\n/, '');

/** The tool's answer, as the JSON text the model reads. */
export const handleRecallTool = (args: { topic: string }, trades?: LoggedTrade[]): string => {
    const topic = (args.topic || '').trim();
    if (!topic) return JSON.stringify({ error: 'recall requires a topic, e.g. {"topic": "BTC long"}' });
    const query = queryFromTopic(topic);

    let note = '';
    try {
        note = namedNote(topic);
    } catch { /* the rest can still answer */ }
    const skills = rankedMatchedSkills(query).slice(0, MAX_SKILLS).map(({ skill }, i) => (i === 0
        ? `SKILL ${skill.slug} (${lastEditedNote(skill)}):\n${fillPlaceholders(skill.body, query)}`
        : `SKILL (also matches) ${skillIndexLine(skill)}`));
    const sections = [
        note,
        ...skills,
        withoutPath(recurringMistakeBlock(query)),
        withoutPath(marketSchemaBlock(query)),
        searchNotebookNotes(topic).map(n => `NOTE ${n.path}:\n${n.excerpt}`).join('\n'),
        similarTradesBlock(query, trades),
    ].filter(Boolean);

    if (sections.length === 0) return JSON.stringify({ result: `No notebook memory found for "${topic}".` });
    const result = sections.join('\n\n');
    return JSON.stringify({
        result: result.length > RESULT_MAX_CHARS ? `${result.slice(0, RESULT_MAX_CHARS)}\n…` : result,
    });
};
