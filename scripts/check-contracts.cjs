#!/usr/bin/env node
/**
 * check-contracts: rules of the app that no screen shows, such as trade maths, grading, limits and what an agent may do.
 * The checks are in `contracts/`, one file per subject. They run in plain node, without a browser or a network.
 *
 * When a check fails, fix the app and not the check, unless the rule itself was changed on purpose.
 */
'use strict';

const { results, ok } = require('./contracts/kit.cjs');

const SUBJECTS = [
    'smallRules', 'security', 'promptSize', 'memories', 'memoryFiles', 'skills', 'skillWrites', 'deskTools',
    'proposalCards', 'tradingLimits', 'signals', 'trackedTrades', 'journalTracking', 'journalLessons',
    'paperTrading', 'screens', 'stores', 'marketLevels', 'marketStructure', 'marketFlow', 'riskStatistics',
    'marketSetups', 'chartIndicators', 'sharedIndicators', 'sharedLevels', 'promptMemory', 'coinMemory',
    'chatTurns',
];

/** What a check may replace, to stand in for the browser. */
const BROWSER_GLOBALS = [
    'localStorage', 'window', 'document', 'fetch', 'Event', 'CustomEvent',
    'dispatchEvent', 'addEventListener', 'removeEventListener', 'electronAPI',
];

/** Runs one check and puts the globals back, so that checks don't depend on each other or on their order. */
const runAlone = async (check) => {
    const before = BROWSER_GLOBALS.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    try {
        await check();
    } catch (error) {
        ok(`${check.name} runs to its end`, false, error instanceof Error ? error.stack : String(error));
    } finally {
        for (const [name, descriptor] of before) {
            delete globalThis[name];
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        }
    }
};

const main = async () => {
    for (const subject of SUBJECTS) {
        for (const check of require(`./contracts/${subject}.cjs`)) await runAlone(check);
    }
    const { passed, failures } = results;
    console.log(`contracts: ${passed} passed, ${failures.length} failed`);
    for (const failure of failures) console.log(`  FAIL ${failure}`);
    if (failures.length > 0) {
        console.error('CONTRACT CHECK FAIL — fix the app, not the check.');
        process.exit(1);
    }
    console.log(`CONTRACT CHECK OK — ${SUBJECTS.length} subjects`);
};

main();
