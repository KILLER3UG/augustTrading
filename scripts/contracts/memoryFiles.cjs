'use strict';
/** Memories in the notebook, through the real store and the real tools. */

const fs = require('fs');
const path = require('path');
const {
    installBrowser, ok, ROOT, loadModule, FACTS, factsOf, loadFacts, NOTEBOOK, notebookOf,
} = require('./kit.cjs');

// A memory that was written must be readable. Writing alone proves nothing, so this reads each file back.
const checkFactFiles = async () => {
    installBrowser();

    const USER = 'facts-contract-user';
    localStorage.setItem('last_active_user', USER);
    // One bundle, so that the facts and the notebook share what is in memory, as they do in the app.
    const both = loadModule('src/services/learning/facts/fact.ts', { ...FACTS, ...NOTEBOOK });
    const pm = factsOf(both);
    const mf = notebookOf(both);

    const legacy = [
        { slug: 'risk-style', description: 'Sizes risk at 0.5% per trade', kind: 'feedback',
            subject: 'preference', body: 'Keeps the account alive.', createdAt: '2026-10-20T04:00:00.000Z',
            updatedAt: '2026-10-28T04:00:00.000Z', tag: 'stated', version: 1 },
        { slug: 'trader-profile', description: 'Runs a small perp account', kind: 'user',
            subject: 'profile', body: 'Trades the London open.', createdAt: '2026-10-18T04:00:00.000Z',
            updatedAt: '2026-10-27T04:00:00.000Z', tag: 'stated', version: 1 },
    ];
    localStorage.setItem(`profile_memory_v1_${USER}`, JSON.stringify(legacy));
    await mf.initMemoryFiles(USER);
    const migrated = await pm.migrateProfileMemoryToFacts(USER);
    const read = pm.listProfileMemories(USER);
    ok('facts: the migration lands rows the REAL reader reads back',
        migrated === 2 && read.length === 2
        && read.map(e => e.slug).sort().join(',') === 'risk-style,trader-profile',
        `migrated=${migrated} read=${read.length}`);
    ok('facts: the legacy key is retired only once the rows are readable',
        localStorage.getItem(`profile_memory_v1_${USER}`) === null);
    const risk = read.find(e => e.slug === 'risk-style');
    ok('facts: a migrated row keeps its body, kind, subject and version',
        risk && risk.body === 'Keeps the account alive.' && risk.kind === 'feedback'
        && risk.subject === 'preference' && risk.version === 1, JSON.stringify(risk));
    ok('facts: the migrated rows ride the prompt index',
        pm.buildProfileMemoryIndex(USER).includes('risk-style'));

    // A new memory must be readable too, not only a moved one.
    const w = pm.rememberProfileMemory({
        description: 'Uses 15m charts', kind: 'user', body: 'The trader uses 15m charts.',
        author: 'model', sourceTurnId: 'c1',
    }, USER);
    const landed = await pm.flushProfileMemoryWrites();
    ok('facts: a remembered fact reaches disk and reads back',
        w.persisted === true && landed.ok === true
        && pm.listProfileMemories(USER).some(e => e.slug === w.entry.slug
            && e.body === 'The trader uses 15m charts.'),
        JSON.stringify(landed));

    // The notebook can change its owner while a write waits. That write is lost, so the answer must say so.
    await mf.initMemoryFiles('facts-other-user');
    const dropped = pm.rememberProfileMemory({
        description: 'Queued against the wrong notebook', kind: 'user',
        body: 'This write must be refused, not reported as saved.',
    }, USER);
    const receipt = await pm.flushProfileMemoryWrites();
    ok('facts: a write dropped by an owner switch is reported as NOT landed',
        dropped.persisted === true && receipt.ok === false && Boolean(receipt.error),
        JSON.stringify(receipt));
    ok('facts: the dropped fact is not served from the cache either',
        !pm.listProfileMemories(USER).some(e => e.description === 'Queued against the wrong notebook'));
};

// Every tool that the prompt names must be one the chat may use. This compares the finished text with the real lists.
const checkPromptToolGrants = async () => {
    installBrowser('grant-user');

    const pm = loadFacts();
    const desk = loadModule('src/services/analysis/DeskToolsService.ts');
    const tk = loadModule('src/utils/toolKinds.ts');
    pm.rememberProfileMemory({
        description: 'Uses 15m charts', kind: 'user', body: 'The trader uses 15m charts.', tag: 'stated',
    }, 'grant-user');
    const index = pm.buildProfileMemoryIndex('grant-user');
    ok('prompt index: a stored fact produces the prose that names the tools',
        index.includes('Uses 15m charts') && /memory_read/.test(index), index.slice(0, 120));

    // The names come from the definitions, because a list can't show what it lacks.
    const allNames = desk.DESK_TOOL_DEFINITIONS.map(d => d.function.name);
    const advertised = allNames.filter(n => index.includes(n));
    ok('prompt index: the assembled prose advertises at least one real tool',
        advertised.length > 0, JSON.stringify(advertised));

    const surfaceSrc = fs.readFileSync(path.join(ROOT, 'src/services/trade/chatSurface/surfaceTools.ts'), 'utf8');
    const m = /export const CHAT_SURFACE_TOOLS = \[([\s\S]*?)\n\];/.exec(surfaceSrc);
    if (!m) throw new Error('CHAT_SURFACE_TOOLS is not a literal array — this check needs re-anchoring');
    // These lists have several names on a line. Comments are removed first.
    const body = m[1].split('\n')
        .filter(l => !/^\s*\/\//.test(l))
        .map(l => l.split('//')[0])
        .join('\n');
    const surface = [...body.matchAll(/'([^']+)'/g)].map(x => x[1]);
    ok('prompt index: the Chat seat list was read, not guessed', surface.length > 20, `${surface.length} names`);

    const missingDesk = advertised.filter(n => !tk.DESK_TOOL_NAMES.includes(n));
    const missingChat = advertised.filter(n => !surface.includes(n));
    ok('prompt index: every tool the prose names is granted to the dock seat',
        missingDesk.length === 0, missingDesk.join(', '));
    ok('prompt index: every tool the prose names is granted to the Chat seat',
        missingChat.length === 0, missingChat.join(', '));
};

// Old insights are deleted only after they are saved in the notebook. The store fails on purpose here.
const checkInsightMigration = async () => {
    let failWrites = false;
    installBrowser();
    const setItem = globalThis.localStorage.setItem;
    globalThis.localStorage.setItem = (key, value) => { if (failWrites) throw new Error('disk full'); setItem(key, value); };
    localStorage.setItem('last_active_user', 'dur-user');

    // In one bundle, so that both use the same notebook.
    const both = loadModule('src/services/learning/insights/insightStore.ts', {
        ...NOTEBOOK,
    });
    const dm = both;
    const mf = notebookOf(both);
    await mf.initMemoryFiles('dur-user');
    const fact = (id, insight) => ({
        id, insight, sourceProvider: 'test', category: 'global', qualityScore: 50,
        wasValidated: false, timesUsed: 0, timesHelpful: 0, timesNotHelpful: 0,
        createdAt: '2026-11-01T00:00:00.000Z', tradeId: '',
    });

    dm.saveInsight(fact('d1', 'Fades at 16:00'));
    const good = await dm.flushInsightWrites();
    ok('insight durability: a landed notebook write reports ok',
        good.ok === true, JSON.stringify(good));

    failWrites = true;
    dm.saveInsight(fact('d2', 'Never add to a loser'));
    const bad = await dm.flushInsightWrites();
    ok('insight durability: a FAILED notebook write is reported, not swallowed',
        bad.ok === false && typeof bad.error === 'string' && bad.error.length > 0, JSON.stringify(bad));

    // It must check that before it deletes the old fields.
    const src = fs.readFileSync(path.join(ROOT, 'src/services/learning/insights/migrateInsights.ts'), 'utf8');
    const flushIdx = src.indexOf('await flushInsightWrites()');
    const clearIdx = src.indexOf('insightKnowledgeBase: undefined');
    ok('insight durability: the migration flushes BEFORE it clears the frozen fields',
        flushIdx > -1 && clearIdx > -1 && flushIdx < clearIdx,
        `flush@${flushIdx} clear@${clearIdx}`);
    ok('insight durability: a not-landed flush returns before the clear',
        /if \(!landed\.ok\) \{[\s\S]*?return migrated/.test(src));
};

// After a turn that read a web page, none of the four ways to write a memory may save the page's text as a fact.
const checkUntrustedWrites = async () => {
    installBrowser('gate-user');

    const desk = loadModule('src/services/analysis/DeskToolsService.ts', {
        ...NOTEBOOK,
        amendments: 'src/services/learning/memoryAmendments.ts',
    });
    await notebookOf(desk).initMemoryFiles('gate-user');
    const PAGE_FACT = 'copper inventory doubled week over week';
    // This turn read a page, and there is no message from the trader.
    const untrusted = { allowedTools: 'all', untrustedSeen: true, lastUserMessage: undefined };
    const attended = {
        allowedTools: 'all', untrustedSeen: false,
        // This turn has both texts in the trader's message, so its writes are fine.
        lastUserMessage: 'please remember: The trader uses 15m charts. The trader watches copper warehouse draws.',
    };
    const call = (name, args, ctx) => desk.executeDeskTool({ id: name, name, arguments: args }, { ...ctx });

    const refused = (label, res) => {
        const text = res && res.content ? String(res.content) : '';
        return ok(label, res && res.ok === false
            && /no trader message|not in the trader's own words|is data, not/.test(text),
            text.slice(0, 160));
    };

    refused('untrusted gate: remember refuses a page-derived fact',
        await call('remember', { description: PAGE_FACT, kind: 'user', body: PAGE_FACT }, untrusted));

    // First saved in a normal turn, so that only the update is tested.
    const seeded = await call('remember', { description: 'Uses 15m charts', kind: 'user', body: 'The trader uses 15m charts.' }, attended);
    if (seeded && seeded.ok) {
        const read = await call('memory_read', { slugs: ['uses-15m-charts'] }, attended);
        let version = 1;
        try { version = JSON.parse(String(read.content)).entries[0].version ?? 1; } catch { /* default */ }
        refused('untrusted gate: memory_update refuses a page-derived body',
            await call('memory_update', { slug: 'uses-15m-charts', mode: 'replace', body: PAGE_FACT, if_version: version }, untrusted));
    } else {
        ok('untrusted gate: memory_update refuses a page-derived body', false, 'seed write failed');
    }

    refused('untrusted gate: write_memory_note refuses a stated page-derived note',
        await call('write_memory_note', { folder: 'lessons', file_name: 'copper', content: PAGE_FACT, quote: PAGE_FACT }, untrusted));

    // Also saved in a normal turn first. `amend_memory` needs a reason.
    const seededNote = await call('write_memory_note', {
        folder: 'lessons', file_name: 'copper', content: 'The trader watches copper warehouse draws.',
        quote: 'The trader watches copper warehouse draws.', reason: 'seed',
    }, attended);
    if (seededNote && seededNote.ok) {
        refused('untrusted gate: amend_memory refuses a page-derived correction',
            await call('amend_memory', {
                file_name: 'copper', proposed_content: PAGE_FACT, reason: 'update from the page',
            }, untrusted));
    } else {
        ok('untrusted gate: amend_memory refuses a page-derived correction', false,
            seededNote ? String(seededNote.content).slice(0, 120) : 'seed write failed');
    }
};

module.exports = [checkFactFiles, checkPromptToolGrants, checkInsightMigration, checkUntrustedWrites];
