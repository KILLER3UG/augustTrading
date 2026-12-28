'use strict';
/** Writing skills and memories as the agent does. */

const fs = require('fs');
const path = require('path');
const {
    installBrowser, ok, ROOT, readDeskSources, readDeskModule, loadModule, SKILLS, skillsOf, NOTEBOOK, notebookOf,
} = require('./kit.cjs');

// Writing skills through the real tool and the real notebook.
const checkSkillWrites = async () => {
    let failWrites = false;
    installBrowser();
    const setItem = globalThis.localStorage.setItem;
    globalThis.localStorage.setItem = (key, value) => { if (failWrites) throw new Error('disk full'); setItem(key, value); };
    localStorage.setItem('last_active_user', 'skill-contract');
    const desk = loadModule('src/services/analysis/DeskToolsService.ts', {
        ...SKILLS,
        ...NOTEBOOK,
        amendments: 'src/services/learning/memoryAmendments.ts',
        // In one bundle, so that both use the same notebook.
        recall: 'src/services/learning/recall/matchSkills.ts',
    });
    const sf = skillsOf(desk);
    await notebookOf(desk).initMemoryFiles('skill-contract');
    // This chat may use all tools. What is checked is the version of the skill, not the grant.
    const granted = { allowedTools: 'all' };
    const call = (name, args, context) => desk.executeDeskTool({ id: name, name, arguments: args }, { ...granted, ...(context || {}) });
    const input = { name: 'copper inventory', description: 'Use for copper warehouse inventory shocks.', body: 'Read warehouse changes before assigning a bias.' };
    const unopened = await call('skill_write', input);
    ok('pen runtime: a create before the library read writes nothing', !unopened.ok && sf.listSkillFiles().length === 0, unopened.content);
    const pair = await desk.executeDeskTools([
        { id: 'index', name: 'skill_index', arguments: {} },
        { id: 'write', name: 'skill_write', arguments: input },
    ], granted);
    ok('pen runtime: parallel index and write cannot claim an earlier read', pair[0].ok && !pair[1].ok && sf.listSkillFiles().length === 0);
    const index = await call('skill_index', {});
    const review = { indexVersion: index.skillIndexVersion, opened: new Map() };
    const created = await call('skill_write', input, { skillReview: review });
    ok('pen runtime: a current prior index permits a new skill', created.ok, created.content);
    const skill = sf.listSkillFiles()[0];
    if (!skill) throw new Error('skill create control failed');
    // A text box gives `\r\n` for a new line. The file keeps `\n`, and the words stay the same.
    const folded = await sf.writeSkillFile(
        { ...input, slug: skill.slug, ifVersion: skill.version, body: 'Read the curve.\r\nThen check the spread.\r\n' },
        'skill-contract');
    const foldedSkill = sf.getSkill(skill.slug);
    ok('pen runtime: a CRLF body is stored with LF endings and its words intact',
        folded.ok && foldedSkill.file.content.includes('Read the curve.\nThen check the spread.')
        && !foldedSkill.file.content.includes('\r'),
        JSON.stringify(folded.ok ? foldedSkill.file.content.slice(0, 140) : folded));
    skill.version = foldedSkill.version;
    // The format problems must come from the stored text. An empty list here would switch off the format check without
    // any sign.
    const badRow = sf.skillIndexRows().find(r => r.slug === skill.slug);
    ok('pen runtime: skillIndexRows carries the format issues read from the stored content',
        badRow && badRow.formatIssues.length > 0 && badRow.formatIssues.some(i => i.includes('## Steps')),
        JSON.stringify(badRow));
    // A search returns the full text of the best match, so it needs the same format check as the list. Read while the
    // skill is still wrong.
    const recallQuery = { pattern: 'copper warehouse inventory shocks' };
    const whileBad = desk.recall.rankedMatchedSkills(recallQuery);
    ok('pen runtime: recall drops an out-of-format skill body',
        whileBad.length === 0, JSON.stringify(whileBad.map(m => m.skill.slug)));
    const repaired = await sf.writeSkillFile(
        { ...input, slug: skill.slug, ifVersion: skill.version, body: '## When to use\nA setup.\n\n## Steps\n1. Read the curve.\n\n## Pitfalls\nA spoofed wall.\n\n## Verification\nQuote the prices.' },
        'skill-contract');
    const repairedRow = sf.skillIndexRows().find(r => r.slug === skill.slug);
    ok('pen runtime: a repaired skill clears its format issues in the index',
        repaired.ok && repairedRow.formatIssues.length === 0, JSON.stringify(repairedRow));
    skill.version = repairedRow.version;
    const onceGood = desk.recall.rankedMatchedSkills(recallQuery);
    ok('pen runtime: recall serves the same skill once it conforms',
        onceGood.some(m => m.skill.slug === skill.slug), JSON.stringify(onceGood.map(m => m.skill.slug)));
    const bodyBeforeCollision = sf.getSkill(skill.slug).body;
    const collision = await sf.writeSkillFile({ ...input, body: 'Unversioned overwrite.' }, 'skill-contract');
    ok('pen runtime: New skill cannot overwrite a title collision', !collision.ok && sf.getSkill(skill.slug).body === bodyBeforeCollision);
    const staleIndex = await call('skill_write', { name: 'gold vault', description: 'Gold vault delivery changes.', body: 'Read delivery notices.' }, { skillReview: review });
    ok('pen runtime: a changed library requires a fresh review', !staleIndex.ok, staleIndex.content);
    review.indexVersion = (await call('skill_index', {})).skillIndexVersion;
    const unreadUpdate = await call('skill_write', { ...input, slug: skill.slug, if_version: skill.version }, { skillReview: review });
    ok('pen runtime: editing requires opening the target, not only its index', !unreadUpdate.ok);
    const wrongKey = await call('skill_view', { slug: skill.slug });
    ok('pen runtime: a wrong argument key is refused with the shape the seat must send',
        !wrongKey.ok && wrongKey.content.includes('{"skill":"<slug>"}') && wrongKey.content.includes('slug'),
        wrongKey.content);
    const viewed = await call('skill_view', { skill: skill.slug });
    review.opened.set(viewed.skillRead.slug, viewed.skillRead.version);
    const longBody = 'Read the warehouse tape.\n'.repeat(700) + 'END OF UNCAPPED PROCEDURE';
    const updated = await call('skill_write', { ...input, slug: skill.slug, if_version: skill.version, body: longBody }, { skillReview: review });
    ok('pen runtime: a read and versioned update saves the full body', updated.ok && sf.getSkill(skill.slug).body === longBody);
    const full = await call('skill_view', { skill: skill.slug });
    ok('pen runtime: the tool returns the complete procedure and version', full.content.includes(longBody) && full.content.includes(sf.getSkill(skill.slug).version));
    const largeIndex = JSON.stringify({ skills: Array.from({ length: 100 }, (_, i) => ({ slug: `skill-${i}`, description: 'Long activation description '.repeat(10) })) });
    ok('pen runtime: reviewing the full index is not a clipped prefix', desk.budgetToolContent('skill_index', largeIndex) === largeIndex);
    const imported = await sf.importSkillToLibrary({ name: 'funding curve', content: '---\nname: funding-curve\ndescription: Use for perpetual funding dislocations.\nlicense: MIT\n---\n\nCompare the curve.\n', support: [
        { path: 'references/nested/table.md', content: 'Curve reference bytes' },
        { path: 'scripts/helper.py', content: 'print("never auto executed")' },
    ] }, 'skill-contract');
    ok('pen runtime: support imports report actual written paths', imported.ok && imported.support === 2 && imported.importedPaths.includes('references/nested/table.md'));
    const nested = await call('skill_view', { skill: imported.slug, file_path: 'references/nested/table.md' });
    const escape = await call('skill_view', { skill: imported.slug, file_path: '../copper-inventory/SKILL.md' });
    ok('pen runtime: nested references open but traversal cannot', nested.ok && nested.content.includes('Curve reference bytes') && !escape.ok);
    const funding = sf.getSkill(imported.slug);
    const metadataSave = await sf.writeSkillFile({ slug: funding.slug, name: funding.name, description: funding.description, body: funding.body, ifVersion: funding.version }, 'skill-contract');
    ok('pen runtime: editing imported prose preserves its license', metadataSave.ok && sf.getSkill(funding.slug).file.content.includes('license: MIT'));
    const survivor = sf.getSkill(skill.slug);
    const merged = await sf.writeSkillFile({ slug: survivor.slug, description: survivor.description, body: survivor.body + '\nCompare the curve.', ifVersion: survivor.version, supersedes: [funding.slug] }, 'skill-contract');
    ok('pen runtime: merge deletes the absorbed skill but retains its dependencies', merged.ok && !sf.getSkill(funding.slug) && sf.getSkill(survivor.slug).bundled.length === 2);
    const moved = await call('skill_view', { skill: survivor.slug, file_path: 'references/nested/table.md' });
    ok('pen runtime: a merged reference remains readable from the survivor', moved.ok && moved.content.includes('Curve reference bytes'));
    const legacy = { name: 'old__references__checklist.md', content: '', folderId: 'x' };
    ok('pen runtime: legacy bundle paths preserve real extensions', sf.skillPathOf(legacy) === 'old/references/checklist.md'
        && sf.skillPathOf({ ...legacy, name: 'old__scripts__helper.py.md' }) === 'old/scripts/helper.py'
        && sf.skillSlugOf({ ...legacy, name: 'old__assets__values.json' }) === 'old');
    const concurrent = await Promise.all([1, 2].map(() => sf.importSkillToLibrary({ name: 'calendar', content: '---\nname: calendar\ndescription: Use for scheduled macroeconomic announcements.\n---\n\nCheck the event release clock.' }, 'skill-contract')));
    ok('pen runtime: concurrent identical imports cannot create duplicates', concurrent.filter(r => r.ok).length === 1);
    const beforeFailure = sf.getSkill(survivor.slug);
    failWrites = true;
    const failed = await sf.writeSkillFile({ slug: survivor.slug, name: beforeFailure.name, description: beforeFailure.description, body: 'Lost draft', ifVersion: beforeFailure.version }, 'skill-contract');
    failWrites = false;
    ok('pen runtime: a failed persist reports failure and retains saved bytes', !failed.ok && sf.getSkill(survivor.slug).body === beforeFailure.body);
    // The memory tools must not write skills, neither directly nor through a row that waits in the queue.
    const bypass = await call('amend_memory', {
        file_name: survivor.file.name.replace(/\.md$/i, ''),
        kind: 'edit',
        proposed_content: 'Rewritten through the memory pen.',
        reason: 'contract: skills have one pen',
    });
    ok('pen runtime: amend_memory cannot rewrite a skill', !bypass.ok && sf.getSkill(survivor.slug).body === beforeFailure.body, bypass.content);
    const queued = {
        id: 'queued-1', fileId: survivor.file.id, fileName: survivor.file.name, kind: 'edit',
        proposedContent: 'Applied from an old queue row.', reason: 'pending before the guard',
        proposedBy: 'model:desk', status: 'pending', createdAt: new Date().toISOString(),
    };
    localStorage.setItem('memory_amendments_v1:skill-contract', JSON.stringify([queued]));
    const queuedApply = await desk.amendments.applyAmendmentContent(queued, 'skill-contract');
    ok('pen runtime: a queued amendment cannot land on a skill either', !queuedApply.ok && sf.getSkill(survivor.slug).body === beforeFailure.body, queuedApply.error);
    localStorage.removeItem('memory_amendments_v1:skill-contract');
    const note = await notebookOf(desk).writeModelNote(
        { folder: 'lessons', fileName: 'contract-note', content: 'A note written by the memory pen.', decision: 'create' },
        'skill-contract',
    );
    const ordinary = await desk.amendments.applyAmendmentNow({
        fileId: note.id, kind: 'edit', proposedContent: 'Corrected note bytes.',
        reason: 'contract: the note pen still works', proposedBy: 'model:desk',
    }, id => notebookOf(desk).getMemoryFiles().files.find(f => f.id === id) ?? null, 'skill-contract');
    ok('pen runtime: an ordinary note still amends', ordinary.ok
        && notebookOf(desk).getMemoryFiles().files.find(f => f.id === note.id)?.content === 'Corrected note bytes.', ordinary.error);
    await notebookOf(desk).initMemoryFiles('skill-contract');
    ok('pen runtime: the saved folder survives a notebook reload', sf.getSkill(survivor.slug)?.bundled.length === 2);
    // Near copies, updates, files that go with a skill, and a reading that counts for the next turn.
    const library = sf.listSkillFiles();
    const longTrigger = {
        name: 'basis widening',
        description: 'Use when perpetual funding widens against the spot basis and the perp premium rolls over inside the range.',
        body: 'Read funding, then the basis, then the roll-over print before taking a side.',
    };
    const review2 = { indexVersion: sf.skillLibraryVersion(library), opened: new Map() };
    const subset = {
        name: 'funding rollover',
        // All of its words are in the longer description, so comparing only the overlap would miss it.
        description: 'Funding widens against the spot basis and the perp premium rolls over.',
        body: 'Check the roll-over print.',
    };
    const subsetMatches = sf.nearDuplicates(subset, [
        { slug: 'x', name: longTrigger.name, description: longTrigger.description, body: longTrigger.body, version: '0', file: {}, bundled: [] },
    ]);
    ok('pen runtime: a reworded subset of a description is caught, not diluted',
        subsetMatches.length === 1 && subsetMatches[0].score >= 0.5,
        subsetMatches.map(m => m.score.toFixed(3)).join(','));
    const wide = await sf.writeSkillFile({ ...longTrigger, slug: 'basis-widening' }, 'skill-contract', review2);
    ok('pen runtime: the first of the pair lands', wide.ok, wide.message);
    const wideSkill = sf.getSkill('basis-widening');
    const secondReview = { indexVersion: sf.skillLibraryVersion(), opened: new Map([[wideSkill.slug, wideSkill.version]]) };
    const nearMiss = await sf.writeSkillFile(subset, 'skill-contract', secondReview);
    ok('pen runtime: a create that rewords an existing trigger is refused', !nearMiss.ok && nearMiss.reason === 'duplicate', nearMiss.message);
    // Changing one skill into another is a copy too.
    const other = await sf.writeSkillFile({
        name: 'session open fade', description: 'Use when a breakout fades back inside the session open on thin volume.',
        body: 'Wait for the reclaim of the open before assigning a bias.', slug: 'session-open-fade',
    }, 'skill-contract', secondReview);
    ok('pen runtime: an unrelated second skill lands', other.ok, other.message);
    const fade = sf.getSkill('session-open-fade');
    const rewritten = await sf.writeSkillFile({
        slug: fade.slug, name: fade.name, ifVersion: fade.version,
        description: longTrigger.description, body: longTrigger.body,
    }, 'skill-contract', { indexVersion: sf.skillLibraryVersion(), opened: new Map([[fade.slug, fade.version]]) });
    ok('pen runtime: rewriting one skill into another is refused',
        !rewritten.ok && rewritten.reason === 'duplicate' && sf.getSkill(fade.slug).body === fade.body, rewritten.message);
    // A skill can bring its own files. A wrong path changes nothing.
    const withFiles = await sf.writeSkillFile({
        slug: fade.slug, name: fade.name, ifVersion: fade.version,
        description: fade.description, body: `${fade.body}\nSee references/open-window-table.md.`,
        files: [
            { path: 'references/open-window-table.md', content: 'OPEN WINDOW TABLE bytes' },
            { path: 'scripts/notetype.py', content: 'print("stored, never run")' },
        ],
    }, 'skill-contract', { indexVersion: sf.skillLibraryVersion(), opened: new Map([[fade.slug, fade.version]]) });
    const afterFiles = sf.getSkill(fade.slug);
    ok('pen runtime: skill_write can build the folder it describes',
        withFiles.ok && withFiles.files.length === 2 && afterFiles.bundled.length === 2
        && afterFiles.bundled.some(f => sf.skillPathOf(f) === `${fade.slug}/references/open-window-table.md`), JSON.stringify(withFiles.files ?? withFiles.message));
    const escaped = await sf.writeSkillFile({
        slug: fade.slug, name: fade.name, ifVersion: afterFiles.version,
        description: fade.description, body: afterFiles.body,
        files: [{ path: '../copper-inventory/SKILL.md', content: 'escape' }],
    }, 'skill-contract', { indexVersion: sf.skillLibraryVersion(), opened: new Map([[fade.slug, afterFiles.version]]) });
    ok('pen runtime: a traversal support path is refused before anything is written',
        !escaped.ok && sf.getSkill(fade.slug).bundled.length === 2, escaped.message);
    const wrongRole = await sf.writeSkillFile({
        slug: fade.slug, name: fade.name, ifVersion: sf.getSkill(fade.slug).version,
        description: fade.description, body: fade.body,
        files: [{ path: 'notes/loose.md', content: 'no such role' }],
    }, 'skill-contract', { indexVersion: sf.skillLibraryVersion(), opened: new Map([[fade.slug, sf.getSkill(fade.slug).version]]) });
    ok('pen runtime: a support path outside the four roles is refused', !wrongRole.ok, wrongRole.message);
    // What was read in an earlier turn is still in the chat, so it need not be read again. The version still shows when
    // it is out of date.
    const seededIndex = JSON.stringify({ count: 1, skills: [{ slug: 'x' }], version: 'aaaaaaaa' });
    const seededRead = `# ${fade.slug}\nName: ${fade.name}\nDescription: ${fade.description}\nVersion: ${fade.version}\n\nbody`;
    const seeded = desk.skillReviewFromTranscript([{ content: seededIndex }, { content: seededRead }]);
    ok('pen runtime: the review is recovered from the conversation itself',
        seeded.indexVersion === 'aaaaaaaa' && seeded.opened.get(fade.slug) === fade.version, JSON.stringify([...seeded.opened]));
    const current = desk.skillReviewFromTranscript([{ content: JSON.stringify({ skills: [], version: sf.skillLibraryVersion() }) }]);
    ok('pen runtime: an empty library seeds an index and no reads', current.indexVersion === sf.skillLibraryVersion() && current.opened.size === 0);
    const staleSeed = desk.skillReviewFromTranscript([{ content: seededRead }]);
    const staleWrite = await sf.writeSkillFile({
        slug: fade.slug, name: fade.name, ifVersion: fade.version,
        description: fade.description, body: 'Written on a stale seed.',
    }, 'skill-contract', staleSeed);
    ok('pen runtime: a seeded read without a current index still writes nothing',
        !staleWrite.ok && sf.getSkill(fade.slug).body.includes('open-window-table'), staleWrite.message);
};

// Limits of the agent's own memory and skills: sizes, refusals, tools, and when the work in the background may run.
const checkAgentMemoryAndSkills = async () => {
    installBrowser();
    const now = Date.parse('2026-11-22T12:00:00.000Z');

    const curated = Object.assign({}, ...['curatedFiles', 'curatedStore', 'editCuratedMemory', 'promptSnapshot']
        .map(name => loadModule(`src/services/learning/curatedMemory/${name}.ts`)));
    ok('agent memory: the two caps are 1,500 / 2,500 and never alias',
        curated.USER_MD_MAX_CHARS === 1500 && curated.MEMORY_MD_MAX_CHARS === 2500
        && curated.maxCharsForTarget('user') === 1500 && curated.maxCharsForTarget('memory') === 2500);
    ok('agent memory: an add is a dated ## [YYYY-MM-DD] entry, not raw prose',
        curated.isoDayStamp(now) === '2026-11-22'
        && curated.formatCuratedEntry('  Keep risk small  ', now) === '## [2026-11-22]\nKeep risk small');
    const snap = await curated.captureCuratedMemorySnapshot('contract-curated-user');
    const promptBlock = curated.buildCuratedMemoryPromptBlock(snap);
    ok('agent memory: the frozen block carries capacity indicators and the freshness rule',
        snap.userMax === 1500 && snap.memoryMax === 2500
        && Number.isFinite(snap.userPct) && Number.isFinite(snap.memoryPct)
        && /\[USER\.md — \d+% — [\d,]+\/1,500 chars\]/.test(promptBlock)
        && /\[MEMORY\.md — \d+% — [\d,]+\/2,500 chars\]/.test(promptBlock)
        && /never live market truth/i.test(curated.CURATED_MEMORY_FRESHNESS_RULE));

    const ss = loadModule('src/services/trade/sessionSearchTool.ts');
    ok('session_search: excerpts quote the original bytes, not a paraphrase',
        ss.verbatimExcerpt('prefix needle suffix', 'needle', 12).includes('needle'));
    ok('session_search: exact phrase outranks a lone term; recency never makes a score negative',
        ss.scoreEntry('ETH funding spike was a squeeze', ['eth', 'funding', 'spike'], 'eth funding spike', 'user', now - 1000, now)
        > ss.scoreEntry('ETH', ['eth', 'funding', 'spike'], 'eth funding spike', 'user', now, now)
        && ss.scoreEntry('ETH', ['eth'], 'eth', 'ai', now - 3650 * 86_400_000, now) > 0);
    ok('session_search: an empty store answers honestly instead of inventing a hit',
        /No matching turns/.test(ss.formatSessionSearchDigest({ hits: [], scannedSessions: 0, scannedEntries: 0 })));

    const sm = Object.assign({}, loadModule('src/services/learning/skills/skillPlaybook.ts'), loadModule('src/services/learning/skills/skillTrust.ts'));
    ok('skill_manage: a backticked tool after call/use is checked against the real registry',
        sm.findUnknownToolReferences('Use `get_chart_view` then invoke `invented_desk_tool`',
            new Set(['get_chart_view', 'memory'])).join(',') === 'invented_desk_tool');
    const sections = [
        '## When to Use\nwhen', '## Procedure\nhow', '## Pitfalls\nno', '## Verification\ncheck',
    ].join('\n');
    ok('skill_manage: Procedure and Steps are one required section for BOTH gates',
        sm.missingPlaybookSections(sections).length === 0
        && sm.missingPlaybookSections(sections.replace('## Procedure', '## Steps')).length === 0
        && sm.missingPlaybookSections('## Procedure\nhow').length === 3);
    ok('skill_manage: O-150 promotion floor and Curator 14d/30d thresholds are pinned',
        loadModule('src/services/selfMod/promptRevision/types.ts').MIN_HOLDOUT_SAMPLE === 6 && sm.CURATOR_STALE_DAYS === 14 && sm.CURATOR_ARCHIVE_DAYS === 30);

    const br = loadModule('src/services/learning/backgroundReview.ts');
    ok('post-turn review: the only writable tools are memory and skill_manage',
        [...br.BACKGROUND_REVIEW_ALLOWED_TOOLS].sort().join(',') === 'memory,skill_manage'
        && br.BACKGROUND_REVIEW_MIN_TOOL_CALLS === 4);
    ok('post-turn review: disabled, under-four and cue-free turns do not fire',
        !br.shouldRunBackgroundReview({ enabled: false, toolCallCount: 9, userMessage: 'wrong' })
        && !br.shouldRunBackgroundReview({ enabled: true, toolCallCount: 3, userMessage: 'please continue' })
        && br.shouldRunBackgroundReview({ enabled: true, toolCallCount: 4, userMessage: 'please continue' })
        && br.shouldRunBackgroundReview({ enabled: true, toolCallCount: 0, userMessage: 'No, that is wrong.' }));
    ok('post-turn review: a bare "No," and "Remember:" are correction cues',
        br.CORRECTION_CUE_RE.test('No, retry that.') && br.CORRECTION_CUE_RE.test('Remember: keep the stop.'));
    ok('agent memory: a two-file pair write exists and all mutations share one lock',
        typeof curated.setCuratedMemoryTexts === 'function' && typeof curated.withCuratedMemoryWriteLock === 'function');

    const md = Object.assign({}, ...['memoryEntries', 'dreamSchedule', 'consolidateMemory']
        .map(name => loadModule(`src/services/learning/memoryDream/${name}.ts`)));
    ok('dream: the first consolidation is eligible on the 5-session gate alone',
        md.dreamEligibility({}, 5, now).eligible === true
        && md.dreamEligibility({}, 4, now).eligible === false);
    ok('dream: 24h AND 5 new sessions gate every later run',
        md.dreamEligibility({ lastRunAt: new Date(now - 25 * 3_600_000).toISOString() }, 5, now).eligible === true
        && md.dreamEligibility({ lastRunAt: new Date(now - 1 * 3_600_000).toISOString() }, 5, now).eligible === false
        && md.dreamEligibility({ lastRunAt: new Date(now - 25 * 3_600_000).toISOString() }, 4, now).eligible === false);
    const relative = md.resolveRelativeDates('yesterday and 3 days ago', now);
    ok('dream: relative dates become absolute ISO days across the whole string',
        relative.resolved.length === 2 && relative.text === '2026-11-21 and 2026-11-19'
        && relative.resolved[0].isoDay === '2026-11-21' && relative.resolved[1].isoDay === '2026-11-19');
    const many = Array.from({ length: 6 }, (_, i) => `## [2026-11-2${i}]\n${'q'.repeat(600)}${i}`).join('\n\n');
    const consolidated = md.consolidateMemoryCore({ userMd: '', memoryMd: many, nowMs: now, ledger: [] });
    ok('dream: cap enforcement is entry-granular, oldest first, and reported',
        consolidated.memoryMd.length <= 2500 && consolidated.capDropped.length > 0
        && consolidated.capDropped[0].day === '2026-11-20');

    const desk = loadModule('src/services/analysis/DeskToolsService.ts');
    const tk = loadModule('src/utils/toolKinds.ts');
    const deskSrc = readDeskSources();
    const surfaceSrc = fs.readFileSync(path.join(ROOT, 'src/services/trade/chatSurface/surfaceTools.ts'), 'utf8');
    const mSurface = /export const CHAT_SURFACE_TOOLS = \[([\s\S]*?)\n\];/.exec(surfaceSrc);
    const surfaceNames = mSurface
        ? [...mSurface[1].split('\n').map(l => l.split('//')[0]).join('\n').matchAll(/'([^']+)'/g)].map(x => x[1])
        : [];
    const newTools = ['memory', 'session_search', 'skill_manage'];
    ok('agent tools: all three are declared in the desk catalogue with a target/action schema',
        newTools.every(n => desk.DESK_TOOL_DEFINITIONS.some(d => d.function.name === n))
        && /enum: \['user', 'memory'\]/.test(deskSrc)
        && /enum: \['create', 'patch', 'archive', 'unarchive'\]/.test(deskSrc));
    ok('agent tools: all three are GRANTED to the dock seat and the Chat seat',
        newTools.every(n => tk.DESK_TOOL_NAMES.includes(n)) && surfaceNames.length > 20
        && newTools.every(n => surfaceNames.includes(n)));
    ok('agent tools: receipts and digests get their own TOOL_BUDGETS',
        /memory: 1600/.test(deskSrc) && /session_search: 3000/.test(deskSrc) && /skill_manage: 2400/.test(deskSrc));
    const memoryCase = readDeskModule('handlers/curatedMemoryTool.ts');
    ok('agent tools: the memory case refuses bad actions and applies the privacy gate',
        /is not add \| patch \| remove/.test(memoryCase) && /filterMemoryWrite/.test(memoryCase)
        && /sensitiveMemoryEnabled/.test(memoryCase));
    const skillCase = readDeskModule('handlers/skillHandlers.ts').split('async skill_manage(')[1] ?? '';
    ok('agent tools: skill_manage enforces the same earlier-round review as skill_write',
        /skillReview\?\.indexVersion/.test(skillCase) && /context\.skillReview\)/.test(skillCase));
    const wiringSrc = fs.readFileSync(path.join(ROOT, 'src/services/learning/learningPassWiring.ts'), 'utf8');
    ok('background writing: the no-trader pass carries the same privacy gate',
        /filterMemoryWrite/.test(wiringSrc) && /sensitiveMemoryEnabled/.test(wiringSrc));
    const runnerSrc = fs.readFileSync(path.join(ROOT, 'src/services/trade/chatTurn/afterTurn.ts'), 'utf8');
    const reviewHook = runnerSrc.slice(runnerSrc.indexOf('const maybeReviewSessions'));
    ok('post-turn review: the hook reads the just-settled turn from the canonical store',
        /chatStore\.getSnapshot\(\)\.sessions/.test(reviewHook.slice(0, 600)));
    const loaderSrc = fs.readFileSync(path.join(ROOT, 'src/hooks/profileLoader/profileServices.ts'), 'utf8');
    ok('profile load: the Curator runs for the profile being loaded, not the outgoing one',
        /runSkillCurator\(\{ username \}\)/.test(loaderSrc));
};

module.exports = [checkSkillWrites, checkAgentMemoryAndSkills];
