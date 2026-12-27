/** Brings skills from old versions into today's format, once. Old ones have no path, and carry a list of results in the head. */

import type { MemoryFile } from '../../../types';
import { updateMemoryFileUnlocked } from '../notebook/notebookFiles';
import { findFolderByName, getMemoryFiles } from '../notebook/notebookState';
import { withNotebookWriteLock } from '../notebook/saveNotebook';
import { SKILL_FOLDER, isSkillFile, skillPathOf, skillSlugOf } from './skillFiles';
import { decodeScalar, yamlString } from './skillMarkdown';

const OLD_RESULTS_MARK = '# august:skill-ledger';
/** The keys that old versions wrote. All other keys belong to the author and stay. */
const OLD_KEYS = new Set([
    'version', 'kind', 'coin', 'timeframe', 'source', 'direction', 'family', 'regime',
    'when', 'predicate', 'strategyFamily', 'signals', 'invalidation', 'horizon', 'sizing',
    'prior', 'audience', 'compatibility', 'approvedBy', 'approvedAt', 'whyAccepted',
    'reason', 'originBotId', 'originBotName', 'originMessageId', 'status', 'wins',
    'losses', 'sample', 'consecutiveLosses', 'recentOutcomes', 'netR', 'grossR',
    'netRKnown', 'netRUnknown', 'rSampled', 'tradeIds', 'evidenceCount', 'birthEvidence',
    'lastEvidenceAt', 'shadow', 'suspendedAt', 'disabledByUser', 'prediction',
    'supersededBy', 'revisedAt', 'manualOnly', 'modified', 'evalVerdict', 'lastEvalAt',
    'refinedAt', 'lastMatchedAt', 'evalStreak', 'controlIds', 'controlWins',
    'controlLosses', 'overriddenIds', 'crossRegimeIds', 'regimeStats',
    'claimTestedEvidence', 'history', 'previousVersion', 'demotion',
]);

const keyValue = (head: string, key: string): string | undefined =>
    decodeScalar(head.match(new RegExp(`^${key}:[ \\t]*(.+)$`, 'mi'))?.[1]);

/** The head without the old keys and without the results, which are always at the end. */
const authorLines = (head: string): string[] => {
    const lines: string[] = [];
    let isOldKey = false;
    for (const line of head.split(/\r?\n/)) {
        if (/^#\s*august:skill-ledger\b/i.test(line.trim())) break;
        const key = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):/)?.[1];
        if (key) isOldKey = OLD_KEYS.has(key);
        if (isOldKey) continue;
        const belongsToKey = /^[ \t]/.test(line) || /^-\s/.test(line);
        if (key || (belongsToKey ? lines.length > 0 : line.trim())) lines.push(line);
    }
    return lines;
};

/** When to use the skill, from an old key or from the text. */
const describe = (head: string, body: string): string | undefined => {
    const when = keyValue(head, 'when')
        || body.match(/^\*\*When:\*\*\s*(.+)$/im)?.[1]
        || body.match(/^##\s*When to use\s*\n+([^\n#]+)$/im)?.[1];
    if (when) return `Use this skill whenever ${when.replace(/\s+/g, ' ').trim().replace(/\.+$/, '')}.`;
    return body.split(/\n\s*\n/).map(p => p.trim()).find(p => p && !/^[#*-0-9]/.test(p))?.slice(0, 280);
};

/** The text of an old skill in today's format. */
export const stripRetiredSkillContent = (content: string, slug: string): string => {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
    if (!match) return content;
    const lines = authorLines(match[1]);
    const head = lines.join('\n');
    const body = match[2].trim();
    const name = keyValue(head, 'name') || slug;
    const description = keyValue(head, 'description') || describe(match[1], body) || `The ${name} procedure.`;
    return [
        '---',
        `name: ${yamlString(name)}`,
        `description: ${yamlString(description)}`,
        ...lines.filter(l => !/^(?:name|description):/i.test(l)),
        '---',
        '',
        body,
        '',
    ].join('\n');
};

interface SkillMigrationResult {
    checked: number;
    migrated: number;
    /** Files that could not be changed. */
    remaining: number;
    changed: string[];
}

/** Changes only the files that need it, so it can run at every start. */
export const migrateSkillLibrary = (username: string): Promise<SkillMigrationResult> => withNotebookWriteLock(async () => {
    const result: SkillMigrationResult = { checked: 0, migrated: 0, remaining: 0, changed: [] };
    const folder = findFolderByName(SKILL_FOLDER);
    if (!folder) return result;
    for (const file of getMemoryFiles().files.filter(f => f.folderId === folder.id)) {
        result.checked += 1;
        const slug = skillSlugOf(file);
        if (!slug) {
            result.remaining += 1;
            continue;
        }
        const path = file.path ? null : skillPathOf(file);
        const patch: Partial<MemoryFile> = {
            ...(path ? { path } : {}),
            ...(isSkillFile(file) && file.content.includes(OLD_RESULTS_MARK) ? { content: stripRetiredSkillContent(file.content, slug) } : {}),
        };
        if (Object.keys(patch).length === 0) continue;
        try {
            await updateMemoryFileUnlocked(file.id, patch, username);
            result.migrated += 1;
            result.changed.push(patch.path ?? file.name);
        } catch {
            result.remaining += 1;
        }
    }
    return result;
});
