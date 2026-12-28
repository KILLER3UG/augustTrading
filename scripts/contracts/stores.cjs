'use strict';
/** What is saved on this computer, and its limits. */

const fs = require('fs');
const path = require('path');
const { installBrowser, ok, ROOT, walk, readSource, loadModule } = require('./kit.cjs');

// What a backup holds and what a restore accepts are two lists. A store on only one of them is lost, and a deleted
// store must leave both. This compares the real lists.
const checkBackupLists = () => {
    const readSrc = readSource;
    const exportSrc = readSrc('src/services/infrastructure/export/backupKeys.ts');
    const listOf = (name) => {
        const m = new RegExp(`const ${name}: readonly string\\[\\] = \\[([\\s\\S]*?)\\n\\];`).exec(exportSrc);
        if (!m) throw new Error(`${name} is not a literal string array — this check needs re-anchoring`);
        // One name per line, so that an apostrophe in a comment is not taken for one.
        return m[1].split('\n').map(l => /^\s*'([^']+)',?\s*$/.exec(l)).filter(Boolean).map(x => x[1]);
    };
    const sweep = listOf('RAW_LOCAL_STORAGE_PREFIXES');
    const restore = listOf('RESTORABLE_PREFERENCE_KEY_PREFIXES');

    const tsFiles = walk(path.join(ROOT, 'src'), { accept: (name) => /\.(ts|tsx)$/.test(name) });
    const owners = tsFiles.filter(f => !f.includes(path.join('infrastructure', 'export') + path.sep));
    const ownerText = owners.map(f => fs.readFileSync(f, 'utf8')).join('\n');

    // Some names are put together when they are used (`tracked_${kind}_v1_${user}`), so the file that does it is
    // checked.
    const DYNAMIC = [
        ['tracked_positions_v1', 'src/services/tracking/positionStore.ts'],
        ['tracked_diagnoses_v1', 'src/services/tracking/positionStore.ts'],
        ['tracked_diagnosis_queue_v1', 'src/services/tracking/positionStore.ts'],
    ];
    const dynamicNames = DYNAMIC.map(([k]) => k);
    const orphans = sweep.filter(p => !dynamicNames.includes(p)
        && !ownerText.includes(p.replace(/_+$/, '')));
    ok('storage: the export list carries no store whose writer is gone',
        orphans.length === 0, orphans.join(', '));
    ok('storage: a dynamically-composed key is only exempt while its builder is there',
        DYNAMIC.every(([k, f]) => sweep.includes(k)
            && fs.existsSync(path.join(ROOT, f))
            && /tracked_/.test(readSrc(f)) && /_v1_/.test(readSrc(f))),
        JSON.stringify(DYNAMIC.map(d => d[0])));
    ok('storage: the export list is non-empty and free of duplicates',
        sweep.length > 20 && new Set(sweep).size === sweep.length, `${sweep.length} entries`);

    // What is exported must also be accepted back.
    const { isRestorablePreferenceKey } = loadModule('src/services/infrastructure/ExportService.ts');
    const unrestorable = sweep.filter(p => !(
        isRestorablePreferenceKey(p)
        || isRestorablePreferenceKey(`${p}_probe-user`)
        || isRestorablePreferenceKey(`${p}:probe-user`)
    ));
    ok('storage: every exported prefix is accepted by the real restore matcher',
        unrestorable.length === 0, unrestorable.join(', '));
    ok('storage: the restore list is a superset of the export list, not a copy',
        restore.length > sweep.length, `${restore.length} vs ${sweep.length}`);

    // Deleted stores must not come back through a backup.
    const gone = ['skill_drafts_v1', 'learning_proposals_v1', 'skill_graveyard_v1_',
        'skill_veto_ledger_v1_', 'weekly_rollup_v1_', 'session_review_counter_v1',
        'supervisor_auto_v1', 'supervisor_last_run_v1', 'supervisor_triaged_v1',
        'approvals_grandfathered_v1', 'book_drafts_seeded_v1', 'learning_judge_gate_v1_',
        'belief_challenge_v1_'];
    ok('storage: no deleted skill-lifecycle store is still exported',
        sweep.every(p => !gone.includes(p)), sweep.filter(p => gone.includes(p)).join(', '));
};

// Drawings are saved in one place, by chat.
const checkDrawingStore = () => {
    const chartSrc = ['TradingChart.tsx', 'chart/chartProps.ts', 'chart/hooks/useDrawings.ts']
        .map(f => readSource(`src/components/trade/${f}`)).join('\n');
    const tradeSrc = fs.readFileSync(path.join(ROOT, 'src/components/trade/TradeView.tsx'), 'utf8');
    ok('drawings: the chart never reads or writes the legacy per-symbol bucket (779cb746 was two live buckets)',
        !chartSrc.includes('loadDrawings(') && !chartSrc.includes('saveDrawings('));
    ok('drawings: TradingChartProps.sessionId is REQUIRED, not optional',
        /sessionId: string;/.test(chartSrc) && !/sessionId\?: string;/.test(chartSrc));
    ok('drawings: the dock chart IS the Analyze chart — one required scope, no legacy escape',
        /sessionId: string;/.test(chartSrc)
        && !/sessionId=\{activeConversationId \?\? undefined\}/.test(tradeSrc));
    ok('drawings: the Analyze chart scopes to the active conversation with a stable fallback',
        /sessionId=\{chatSnap\.activeId \?\? 'analyze'\}/.test(tradeSrc));
    // The chart reads the same calculations as the desk's tools.
    ok('studies: the chart consumes the desk cores (volumeProfileCore, orderFlowCore) instead of copying them',
        /from '\.\.\/\.\.\/\.\.\/services\/market\/volumeProfileCore'/.test(readSource('src/components/trade/chart/plotPainters.ts'))
        && /from '\.\.\/\.\.\/\.\.\/services\/market\/orderFlowCore'/.test(readSource('src/components/trade/chart/studies.ts')));
    const drawingSrc = fs.readFileSync(path.join(ROOT, 'src/services/trade/drawings/store.ts'), 'utf8');
    ok('drawings: a failed merge read never writes the partial mirror (16b5f909 left the clobber path)',
        /if \(!res\.ok\) return false;/.test(drawingSrc));
};

// When reading the saved drawings fails, nothing is overwritten.
const checkDrawingSaveFailure = async () => {
    installBrowser();
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
    const cd = loadModule('src/services/trade/chartDrawings.ts');
    const files = new Map();
    globalThis.electronAPI = {
        isElectron: true,
        store: {
            read: async k => /trade_session_drawings_v1_contract_/.test(k)
                ? { ok: false, error: 'contract read failure' }
                : { ok: true, value: files.has(k) ? files.get(k) : null },
            write: async (k, v) => { files.set(k, v); return { ok: true }; },
            remove: async k => { files.delete(k); return { ok: true }; },
        },
    };
    const sid = 'contract-fail-' + Date.now();
    const legacyKey = 'trade_drawings_v1_contract_BTCUSDT';
    const sessionKey = 'trade_session_drawings_v1_contract_' + sid;
    const drawing = (id) => [{ id, kind: 'trend', points: [{ t: 1, p: 2 }, { t: 3, p: 4 }], color: '#ffffff', createdAt: 1 }];
    // The old place is localStorage, not the file store.
    globalThis.localStorage.setItem(legacyKey, JSON.stringify(drawing('legacy')));
    files.set(sessionKey, JSON.stringify({ ETHUSDT: drawing('eth') }));
    const migrated = await cd.loadSessionDrawingsWithLegacy(sid, 'BTCUSDT', 'contract');
    await new Promise(resolve => setTimeout(resolve, 10));
    const sessionAfter = JSON.parse(files.get(sessionKey) ?? '{}');
    const legacyStillThere = globalThis.localStorage.getItem(legacyKey) !== null;
    ok('drawings: a failed session read keeps the legacy key and the file\'s other coin',
        migrated.length === 1
        && legacyStillThere
        && Array.isArray(sessionAfter.ETHUSDT) && sessionAfter.ETHUSDT.length === 1
        && sessionAfter.BTCUSDT === undefined,
        JSON.stringify({ migrated: migrated.length, legacy: legacyStillThere, session: sessionAfter }));
};

// Stores with a limit keep the newest entries and say what they dropped.
const checkStoreLimits = async () => {
    installBrowser();
    const realWarn = console.warn;
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
    const warns = [];
    console.warn = (...args) => { warns.push(args.join(' ')); };
    try {
        // Drawings are saved by coin, so the number of coins has a limit too.
        const cd = loadModule('src/services/trade/chartDrawings.ts');
        const sid = 'contract-coins-' + Date.now();
        const last = cd.MAX_COINS_PER_SESSION_DRAWINGS + 2;
        for (let i = 0; i <= last; i++) {
            cd.saveSessionDrawings(sid, 'COIN' + i, [{ id: 'd' + i, kind: 'hline', points: [{ t: i, p: 100 + i }], color: '#ffffff', createdAt: 1000 + i }], 'contract');
        }
        await cd.flushDrawings();
        const savedMap = JSON.parse(globalThis.localStorage.getItem(`trade_session_drawings_v1_contract_${sid}`) || '{}');
        ok('drawings: one session keeps at most MAX_COINS_PER_SESSION_DRAWINGS coins, newest kept',
            Object.keys(savedMap).length === cd.MAX_COINS_PER_SESSION_DRAWINGS
            && savedMap.COIN0 === undefined
            && savedMap['COIN' + last] !== undefined,
            JSON.stringify({ coins: Object.keys(savedMap).length }));
        ok('drawings: a coin evicted by the cap is reported, not silently dropped',
            warns.some(w => w.includes('[chartDrawings]') && w.includes('COIN0')),
            warns.join(' | '));
        // Drawings from the old store are old, but they must be kept: the old store is deleted after the import.
        cd.saveSessionDrawings(sid, 'LEGACY', [{ id: 'legacy', kind: 'hline', points: [{ t: 1, p: 1 }], color: '#ffffff', createdAt: 1 }], 'contract');
        await cd.flushDrawings();
        const afterLegacy = JSON.parse(globalThis.localStorage.getItem(`trade_session_drawings_v1_contract_${sid}`) || '{}');
        ok('drawings: the coin being written survives the cap even when its shapes are old',
            afterLegacy.LEGACY !== undefined
            && Object.keys(afterLegacy).length === cd.MAX_COINS_PER_SESSION_DRAWINGS,
            JSON.stringify({ coins: Object.keys(afterLegacy).length }));

        const tf = loadModule('src/services/tools/forgedTools/forgedToolStore.ts');
        for (let i = 0; i <= tf.MAX_FORGED_TOOLS + 2; i++) {
            tf.proposeForgedTool({ name: `Contract Tool ${i}`, description: 'contract', parameters: {}, urlTemplate: `https://example.com/${i}` }, 'contract');
        }
        const tools = tf.loadForgedTools();
        ok('toolForge: the store keeps at most MAX_FORGED_TOOLS rows, newest kept',
            tools.length === tf.MAX_FORGED_TOOLS
            && !tools.some(t => t.id === 'custom_contract_tool_0')
            && tools.some(t => t.id === `custom_contract_tool_${tf.MAX_FORGED_TOOLS + 2}`),
            JSON.stringify({ count: tools.length }));
        ok('toolForge: an evicted tool is reported, not silently dropped',
            warns.some(w => w.includes('[toolForge]') && w.includes('custom_contract_tool_0')),
            warns.join(' | '));

        // A confirmed tool stays before a retired one, even an older one. Written directly, so that the times are
        // fixed.
        globalThis.localStorage.removeItem('desk_tools_forged_v1');
        const seedTool = (id, status, updatedAt) => ({
            id, status, updatedAt, createdAt: updatedAt, uses: 0, successes: 0,
            proposal: { name: id, description: 'contract', parameters: {}, urlTemplate: `https://example.com/${id}` },
        });
        const seeded = [
            seedTool('custom_contract_confirmed', 'confirmed', '2000-01-01T00:00:00.000Z'),
            seedTool('custom_contract_retired', 'retired', '2999-01-01T00:00:00.000Z'),
        ];
        for (let i = 0; i < tf.MAX_FORGED_TOOLS - 1; i++) {
            seeded.push(seedTool(`custom_contract_filler_${i}`, 'candidate', `2020-01-01T00:00:${String(i).padStart(2, '0')}.000Z`));
        }
        globalThis.localStorage.setItem('desk_tools_forged_v1', JSON.stringify(seeded));
        tf.proposeForgedTool({ name: 'Contract Newest', description: 'contract', parameters: {}, urlTemplate: 'https://example.com/newest' }, 'contract');
        const afterStatus = tf.loadForgedTools();
        ok('toolForge: eviction keeps confirmed before a NEWER retired row, then ranks by recency',
            afterStatus.length === tf.MAX_FORGED_TOOLS
            && afterStatus.some(t => t.id === 'custom_contract_confirmed')
            && !afterStatus.some(t => t.id === 'custom_contract_retired')
            && !afterStatus.some(t => t.id === 'custom_contract_filler_0')
            && afterStatus.some(t => t.id === `custom_contract_filler_${tf.MAX_FORGED_TOOLS - 2}`)
            && afterStatus.some(t => t.id === 'custom_contract_newest'),
            JSON.stringify({ count: afterStatus.length, droppedRetired: !afterStatus.some(t => t.id === 'custom_contract_retired') }));

        const cl = loadModule('src/utils/checklist.ts');
        const many = Array.from({ length: cl.MAX_CHECKLIST_ITEMS + 5 }, (_, i) => ({ id: 'item' + i, label: 'Item ' + i }));
        const stored = cl.saveChecklistConfig({ enabled: true, items: many });
        ok('checklist: a write caps the item list and returns what was stored',
            stored.items.length === cl.MAX_CHECKLIST_ITEMS
            && cl.loadChecklistConfig().items.length === cl.MAX_CHECKLIST_ITEMS,
            JSON.stringify({ stored: stored.items.length }));
        ok('checklist: the items dropped by the cap are reported, not silently dropped',
            warns.some(w => w.includes('[checklist]')),
            warns.join(' | '));
        // Built-in items always stay. The rest keeps the newest, which are at the end of the list.
        const withDefaults = [...cl.DEFAULT_CHECKLIST,
            ...Array.from({ length: cl.MAX_CHECKLIST_ITEMS + 5 }, (_, i) => ({ id: 'custom' + i, label: 'Custom ' + i }))];
        const fitted = cl.saveChecklistConfig({ enabled: true, items: withDefaults });
        const keptTail = withDefaults.slice(withDefaults.length - (cl.MAX_CHECKLIST_ITEMS - cl.DEFAULT_CHECKLIST.length));
        ok('checklist: the cap keeps every default and the NEWEST custom items, in stored order',
            fitted.items.length === cl.MAX_CHECKLIST_ITEMS
            && JSON.stringify(fitted.items.map(i => i.id))
                === JSON.stringify([...cl.DEFAULT_CHECKLIST.map(i => i.id), ...keptTail.map(i => i.id)]),
            JSON.stringify(fitted.items.map(i => i.id)));
        ok('checklist: a capped write reads back unchanged',
            JSON.stringify(cl.loadChecklistConfig().items) === JSON.stringify(fitted.items));
        // A list from before the limit is cut when it is read, and that is reported.
        const warnsBeforeLegacy = warns.length;
        localStorage.setItem('trading_checklist_v1', JSON.stringify({ enabled: true, items: withDefaults }));
        const legacy = cl.loadChecklistConfig();
        ok('checklist: a legacy over-cap blob loads capped through the same fitter',
            legacy.items.length === cl.MAX_CHECKLIST_ITEMS
            && JSON.stringify(legacy.items.map(i => i.id)) === JSON.stringify(fitted.items.map(i => i.id)),
            JSON.stringify({ loaded: legacy.items.length }));
        ok('checklist: the read-time trim is reported, not silent',
            warns.slice(warnsBeforeLegacy).some(w => w.includes('[checklist]')));
    } finally {
        console.warn = realWarn;
    }
};

// Searching old chats. The dates are applied before the ranking, so that they can't empty a list that was already cut.
const checkChatSearch = async () => {
    const ss = loadModule('src/services/infrastructure/sessionSearch.ts');
    ok('session search: a stopword-only query returns nothing (no full dump)',
        (await ss.searchChatHistory('the and of')).length === 0);
    ok('session search: a full window is accepted and returns an array',
        Array.isArray(await ss.searchChatHistory('anything', undefined, 5, { sinceMs: 0, untilMs: Date.now() + 86_400_000 })));
    ok('session search: a window before every stored message returns nothing',
        (await ss.searchChatHistory('anything', undefined, 5, { untilMs: Date.parse('2000-01-01') })).length === 0);
};

// On the desktop, profiles are files. A write is read back before it counts as saved, and the list of profiles comes
// from the files.
const checkDesktopProfiles = async () => {
    installBrowser();
    const backing = new Map();
    let dropWrites = false;
    globalThis.electronAPI = {
        isElectron: true,
        store: {
            read: async (k) => {
                if (dropWrites) return { ok: false, error: 'disk full' };
                return backing.has(k) ? { ok: true, value: backing.get(k) } : { ok: true, value: null };
            },
            write: async (k, v) => {
                if (dropWrites) return { ok: false, error: 'disk full' };
                backing.set(k, v);
                return { ok: true };
            },
            remove: async (k) => { backing.delete(k); return { ok: true }; },
            list: async (prefix) => ({ ok: true, keys: [...backing.keys()].filter(k => k.startsWith(prefix)) }),
        },
    };
    globalThis.localStorage.setItem('last_active_user', 'store-user');

    // In one bundle, so that both use the same bridge.
    const dbs = loadModule('src/services/infrastructure/dbService.ts', {
        sb: 'src/services/infrastructure/storeBackend.ts',
    });
    await dbs.initDatabase();
    ok('profile store: the DESKTOP backend is selected, not IndexedDB or SQLite',
        (await dbs.getStorageInfo()).storageType === 'files',
        JSON.stringify(await dbs.getStorageInfo()));

    await dbs.saveUserProfile('Store User', { finalTradeSummary: null, settings: { activeFrameworks: [] } });
    const readBack = await dbs.getUserProfile('Store User');
    ok('profile store: a save is readable back through the same API',
        !!readBack && readBack.username === 'Store User', JSON.stringify(readBack?.username));

    // The names come from the files.
    await dbs.saveUserProfile('Alpha', {});
    const names = await dbs.getAllUsernames();
    ok('profile store: usernames are enumerated from the store, not an index',
        names.includes('Store User') && names.includes('Alpha'), JSON.stringify(names));

    // A store that can't save must not say that it did.
    dropWrites = true;
    let refused = '';
    try { await dbs.saveUserProfile('Store User', { settings: { activeFrameworks: ['x'] } }); }
    catch (e) { refused = e instanceof Error ? e.message : String(e); }
    ok('profile store: a write the backend dropped is REFUSED, not reported saved',
        refused.length > 0, refused || 'no error raised');
    dropWrites = false;

    // A deleted profile is gone from the list.
    await dbs.deleteUserProfile('Alpha');
    const afterDelete = await dbs.getAllUsernames();
    ok('profile store: a deleted profile is gone from the store and the listing',
        !afterDelete.includes('Alpha') && (await dbs.getUserProfile('Alpha')) === undefined,
        JSON.stringify(afterDelete));
};

module.exports = [
    checkBackupLists,
    checkDrawingStore,
    checkDrawingSaveFailure,
    checkStoreLimits,
    checkChatSearch,
    checkDesktopProfiles,
];
