import { skillFormatIssues } from '../../../../utils/skillFrontmatter';
import type { SkillManageAction } from '../../../learning/skills/manageSkill';
import { getSkill, skillLibraryVersion, skillPathOf } from '../../../learning/skills/skillFiles';
import { skillIndexRows } from '../../../learning/skills/skillIndex';
import { SKILL_FILES_SAMPLE_CAP, formatSkillUri, isSafeSkillRelativePath, parseSkillUri } from '../../../learning/skills/skillUri';
import { skillWriteRejection, writeSkillFile } from '../../../learning/skills/writeSkill';
import { CHART_ACTION_TOOL_DEFS } from '../toolSchemas/chartToolSchemas';
import { rejectedResult } from '../toolResults';
import { asString } from '../internal';
import { DESK_TOOL_DEFINITIONS } from '../definitions';
import { DESK_BOOT_SESSION_ID } from '../toolCache';
import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolHandlers, DeskToolResult } from '../types';

async function viewSkill(call: DeskToolCall, context: DeskToolContext): Promise<DeskToolResult | DeskToolBody> {
    let content: string;
    // Opens the skill itself with a list of its files, or one of those files. Only files in the skill's own folder can
    // be opened.
    const rawSkillArg = asString(call.arguments.skill).trim();
    const parsedUri = parseSkillUri(rawSkillArg);
    const wanted = parsedUri ? parsedUri.slug : rawSkillArg;
    const filePath = asString(call.arguments.file_path || '').trim() || (parsedUri?.file ?? '');
    if (!wanted) {
        // Say what was received. A model that sent the name under another key would otherwise repeat the same call.
        const received = Object.keys(call.arguments ?? {}).join(', ') || 'no arguments';
        return rejectedResult(call, `skill_view rejected: pass {"skill":"<slug>"} — the slug exactly as skill_index lists it (got ${received}).`);
    }
    const skill = getSkill(wanted);
    if (!skill) return rejectedResult(call, `skill_view rejected: no skill named "${wanted}" in the index`);
    // Reading a skill counts as using it. A failure here must not fail the read.
    void import('../../../learning/skills/skillStatus')
        .then(m => m.touchSkillUsage(skill.slug))
        .catch(() => { /* best-effort */ });
    const relative = (file: typeof skill.bundled[number]): string => {
        const path = skillPathOf(file) ?? file.name;
        return path.startsWith(`${skill.slug}/`) ? path.slice(skill.slug.length + 1) : path;
    };
    const bundled = skill.bundled.map(relative);
    const skillDir = `notebook:skills/${skill.slug}`;
    const substitute = (text: string): string => text
        // Skills written for other tools use these names, with or without a prefix.
        .replace(/\$\{(?:AUGUST_|HERMES_)?SKILL_DIR\}/g, skillDir)
        .replace(/\$\{(?:AUGUST_|HERMES_)?SESSION_ID\}/g, context.sessionId || DESK_BOOT_SESSION_ID);
    if (filePath) {
        if (!isSafeSkillRelativePath(filePath)) {
            return rejectedResult(call, `skill_view rejected: "${filePath}" must stay inside this skill's folder`);
        }
        const hit = skill.bundled.find(f => relative(f) === filePath
            || relative(f) === `${filePath}.md`);
        if (!hit) {
            return rejectedResult(call, `skill_view rejected: "${filePath}" is not one of ${skill.slug}'s bundled files (${bundled.join(', ') || 'none'})`);
        }
        return { content: `# ${filePath} — bundled file of ${skill.slug}\n\n${substitute(hit.content)}` };
    }
    const sampledUris = bundled
        .filter(b => b !== 'SKILL.md' && isSafeSkillRelativePath(b))
        .slice(0, SKILL_FILES_SAMPLE_CAP)
        .map(b => formatSkillUri(skill.slug, b));
    const skillFilesXml = sampledUris.length > 0
        ? `\n\n<skill_files>\n${sampledUris.map(u => `<file>${u}</file>`).join('\n')}\n</skill_files>`
        : '';
    content = `# ${skill.slug}\nName: ${skill.name}\nDescription: ${skill.description}\nVersion: ${skill.version}\n\n${substitute(skill.body)}`
        + (bundled.length ? `\n\n## Bundled files (open one with file_path)\n${bundled.map(b => `- ${b}`).join('\n')}` : '')
        + skillFilesXml;
    // A badly formatted skill can still be opened, so that it can be repaired. The reader has to be told.
    const formatIssues = skillFormatIssues(skill.file.content);
    if (formatIssues.length > 0) {
        content = `Out of format — this skill is NOT loaded into the prompt and must not be applied as procedure. `
            + `Missing: ${formatIssues.map(i => i.what).join('; ')}. `
            + `Repair it with skill_manage (action: patch) against this slug (read skill_index first), not a new skill.\n\n` + content;
    }
    return { toolCallId: call.id, name: call.name, ok: true, content, skillRead: { slug: skill.slug, version: skill.version } };
}

/** The skill library: list, read, write and patch. */
export const skillTools: DeskToolHandlers = {
    async skill_index(call) {
        const rows = skillIndexRows();
        const version = skillLibraryVersion();
        const content = JSON.stringify({
            count: rows.length,
            skills: rows,
            version,
            note: 'Review every description. Open related skills with skill_view before updating or merging them. Create only when none covers the procedure. A row whose formatIssues is non-empty is out of format — it is NOT loaded into the prompt and must not be applied; open it with skill_view and repair it, or leave it to the trader.',
        });
        return { toolCallId: call.id, name: call.name, ok: true, content, skillIndexVersion: version };
    },

    skill_reader: viewSkill,

    read_skill: viewSkill,

    skill_view: viewSkill,

    async skill_write(call, context) {
        if (!context.skillReview?.indexVersion) {
            return rejectedResult(call, 'skill_write rejected: call skill_index and review the whole library in an earlier round before writing.');
        }
        try {
            const raw = call.arguments.supersedes;
            const supersedes = Array.isArray(raw)
                ? raw.map(String)
                : typeof raw === 'string' && raw.trim()
                    ? raw.split(',').map(s => s.trim()).filter(Boolean)
                    : undefined;
            const rawFiles = call.arguments.files;
            const files = Array.isArray(rawFiles)
                ? rawFiles
                    .map(item => (item && typeof item === 'object')
                        ? { path: asString((item as { path?: unknown }).path), content: asString((item as { content?: unknown }).content) }
                        : null)
                    .filter((f): f is { path: string; content: string } => f !== null && f.path !== '')
                : undefined;
            const result = await writeSkillFile({
                slug: asString(call.arguments.slug) || undefined,
                name: asString(call.arguments.name) || undefined,
                description: asString(call.arguments.description),
                body: asString(call.arguments.body),
                ifVersion: asString(call.arguments.if_version) || undefined,
                supersedes,
                files,
            }, undefined, context.skillReview);
            if (!result.ok) {
                return rejectedResult(call, skillWriteRejection(result));
            }
            const content = JSON.stringify({
                saved: true,
                slug: result.slug,
                created: result.created,
                version: result.version,
                merged: result.merged,
                ...(result.files.length ? { files: result.files } : {}),
                ...(result.mergeFailures.length ? { mergeFailures: result.mergeFailures } : {}),
                note: result.created
                    ? 'Skill created in the library.'
                    : 'Skill updated in place. Do not narrate this write in your reply.',
            });
            return { content };
        } catch (err) {
            return rejectedResult(call, `skill_write rejected: ${err instanceof Error ? err.message : String(err)}`);
        }
    },

    async skill_manage(call, context) {
        const { skillManage } = await import('../../../learning/skills/manageSkill');
        const actionRaw = asString(call.arguments.action).toLowerCase() as SkillManageAction;
        const knownTools = new Set<string>([
            ...DESK_TOOL_DEFINITIONS.map(d => d.function.name),
            ...CHART_ACTION_TOOL_DEFS.map(d => d.function.name),
            'load_tools',
        ]);
        // As with `skill_write`, the model must have read all skills in an earlier round.
        if (!context.skillReview?.indexVersion) {
            return rejectedResult(call, 'skill_manage rejected: call skill_index and review the whole library in an earlier round before creating or patching a skill.');
        }
        const manageReceipt = await skillManage({
            action: actionRaw,
            slug: asString(call.arguments.slug) || undefined,
            name: asString(call.arguments.name) || undefined,
            description: asString(call.arguments.description) || undefined,
            body: asString(call.arguments.body) || undefined,
            old_text: asString(call.arguments.old_text) || undefined,
            new_text: asString(call.arguments.new_text) || undefined,
            if_version: asString(call.arguments.if_version) || undefined,
            source_session_id: context.sessionId ?? undefined,
            // Why the skill changed, and which model changed it.
            provenance: {
                ...(typeof call.arguments.reason === 'string' ? { rationale: call.arguments.reason } : {}),
                ...(context.modelName ? { modelId: context.modelName } : {}),
                recordedAt: new Date().toISOString(),
            },
        }, knownTools, undefined, context.skillReview);
        return {
            toolCallId: call.id,
            name: call.name,
            ok: manageReceipt.ok,
            content: JSON.stringify(manageReceipt),
        };
    },
};
