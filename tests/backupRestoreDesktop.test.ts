/**
 * Settings → Data on the DESKTOP (Tauri): back up, carry the file to a fresh
 * machine, Import, Restore — and every store comes back where its reader looks.
 *
 * The desktop is where the backup's store split lives. Profiles are files and
 * their chart screenshots are separate files (`dbService` + `messageImageStore`).
 * The chat sessions and the notebook are storeBackend files. The raw-localStorage
 * owners (`ExportService` › `RAW_LOCAL_STORAGE_PREFIXES`) read `localStorage`
 * directly. A restore that writes one of those to the wrong side reports
 * success, and the trader finds the hole later.
 *
 * Nothing here re-implements a step. The backing-up machine runs the real
 * `createBackup` and `exportBackupToFile`. The restoring machine is a separate
 * process (`helpers/restoreOnFreshDesktop.ts`) with an empty store. It runs the
 * real `importBackupFromText` + `restoreBackup` and reads back through the
 * app's readers.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveObjectURL } from 'node:buffer';
import { installDesktopMachine } from './helpers/desktopMachine';
import { createBackupListIndexedDb } from './helpers/backupListIndexedDb';
import {
    CHART_IMAGE, CHAT_SESSIONS, CONVERSATION, NOTEBOOK_KEY, NOTEBOOK_VALUE, PROFILE, RAW_KEYS,
    SESSION_IMAGE, USER, chatSessionsKey,
} from './helpers/desktopBackupScenario';

const g = globalThis as unknown as Record<string, unknown>;
const machine = installDesktopMachine();
const backupList = createBackupListIndexedDb();
g.indexedDB = backupList.factory;

/** The download `exportBackupToFile` starts: an `<a download>` clicked on a
 *  blob URL. The click resolves the blob before the URL is revoked. */
let downloaded: { name: string; blob: Blob } | null = null;
g.document = {
    createElement: () => {
        const anchor = { href: '', download: '', click: () => {
            const blob = resolveObjectURL(anchor.href);
            if (blob) downloaded = { name: anchor.download, blob: blob as unknown as Blob };
        } };
        return anchor;
    },
    addEventListener: () => {}, removeEventListener: () => {},
};

const backups = () => import('../src/services/infrastructure/BackupService');

let workDir = '';
let backupText = '';
let backupFile: Record<string, unknown> = {};

before(async () => {
    workDir = mkdtempSync(path.join(tmpdir(), 'august-backup-'));
    for (const [key, value] of Object.entries(RAW_KEYS)) machine.local.storage.setItem(key, value);

    // Every store written through its own writer, as the app writes it.
    const { saveUserProfile } = await import('../src/services/infrastructure/dbService');
    const { writeStore } = await import('../src/services/infrastructure/storeBackend');
    const { setPreference } = await import('../src/services/infrastructure/PreferencesService');
    await saveUserProfile(USER, {
        conversations: PROFILE.conversations,
        tradeLog: [], tradeSummaries: [], finalTradeSummary: null, settings: PROFILE.settings,
    });
    const wrote = await writeStore(chatSessionsKey(), JSON.stringify(CHAT_SESSIONS));
    assert.ok(wrote.ok, `seeding the chat sessions failed: ${wrote.error}`);
    await setPreference(NOTEBOOK_KEY, NOTEBOOK_VALUE);

    // Settings → Data: Back up now, then Export.
    const { createBackup, exportBackupToFile } = await backups();
    const meta = await createBackup(USER);
    assert.ok(meta, 'createBackup returned null');
    await exportBackupToFile(meta.id);
    assert.ok(downloaded, 'exportBackupToFile started no download');
    backupText = await (downloaded as { blob: Blob }).blob.text();
    backupFile = JSON.parse(backupText) as Record<string, unknown>;
});

after(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe('the desktop machine stores the data where the test expects it', () => {
    it('keeps the screenshot out of the profile file and in its own image file', () => {
        const profileFile = [...machine.files.entries()].find(([k]) => k.startsWith('prefs/user_profile_v1_'));
        assert.ok(profileFile, 'no profile file on the desktop store');
        assert.ok(!profileFile[1].includes(CHART_IMAGE), 'the profile file carries the image inline');
        assert.ok([...machine.files.keys()].some(k => k.startsWith('images/')), 'no image file was written');
        assert.equal(machine.local.storage.getItem(chatSessionsKey()), null, 'chat sessions sit in localStorage, not the file store');
    });
});

describe('the exported backup file', () => {
    it('carries the conversation with its screenshot', () => {
        const conversations = backupFile.conversations as typeof PROFILE.conversations;
        const message = conversations.find(c => c.id === CONVERSATION.id)?.messages.find(m => m.id === 'msg-user');
        assert.deepEqual(message?.images, [CHART_IMAGE]);
    });

    it('carries every chat session, the notebook and every raw-listed key in the sidecar', () => {
        const prefs = backupFile._preferencesBackup as Record<string, unknown> | undefined;
        assert.ok(prefs, 'no _preferencesBackup sidecar');
        const sessions = prefs[chatSessionsKey()] as Array<{ id: string }> | undefined;
        assert.deepEqual(sessions?.map(s => s.id), CHAT_SESSIONS.map(s => s.id));
        // A file-backed key is listed under its escaped spelling; both address the same file.
        assert.ok(NOTEBOOK_KEY in prefs || NOTEBOOK_KEY.replace(' ', '-20') in prefs, `the notebook (${NOTEBOOK_KEY}) is missing`);
        for (const key of Object.keys(RAW_KEYS)) assert.ok(key in prefs, `raw key ${key} is missing`);
    });

    it('carries each store once, under one spelling', async () => {
        const { listedKeyFor } = await import('../src/services/infrastructure/PreferencesService');
        const prefs = backupFile._preferencesBackup as Record<string, unknown>;
        const byAddress = new Map<string, string[]>();
        for (const key of Object.keys(prefs)) {
            const address = listedKeyFor(key);
            byAddress.set(address, [...(byAddress.get(address) ?? []), key]);
        }
        assert.deepEqual([...byAddress.values()].filter(keys => keys.length > 1), []);
    });

    it('carries no profile file in the preferences sidecar', () => {
        // The desktop profile shares the file store's `prefs/` root. It travels
        // as the envelope; a sidecar copy is a duplicate the restore then
        // reports as a skipped key.
        const prefs = backupFile._preferencesBackup as Record<string, unknown>;
        assert.deepEqual(Object.keys(prefs).filter(k => k.startsWith('user_profile_v1_')), []);
    });
});

describe('restoring the file on a fresh desktop', () => {
    let observed: Record<string, unknown> & {
        crashed?: string;
        imported: { ok: boolean; error: string | null; errors: string[] };
        restore: { success: boolean; error?: string; skippedPreferenceKeys?: string[] } | null;
        activeUser: string;
        conversations: Array<{ id: string; messages: Array<{ id: string; text: string; images: string[] | null }> }>;
        sessions: Array<{ id: string; entries: Array<{ id: string; text: string; image: string | null; imageOmitted: { bytes: number; mime: string } | null }> }>;
        activeSession: string;
        signalIds: string[];
        rawLocalStorage: Record<string, string | null>;
        notebook: string | null;
        files: string[];
        profileFile: string | null;
    };

    before(() => {
        const backupPath = path.join(workDir, 'august_backup.json');
        const outPath = path.join(workDir, 'observed.json');
        writeFileSync(backupPath, backupText);
        const child = spawnSync(process.execPath, [
            '--import', 'tsx',
            path.join('tests', 'helpers', 'restoreOnFreshDesktop.ts'),
            backupPath, outPath,
        ], { cwd: process.cwd(), encoding: 'utf8', timeout: 60_000 });
        let raw = '';
        try { raw = readFileSync(outPath, 'utf8'); } catch { /* reported below */ }
        assert.ok(raw, `the fresh machine wrote nothing (exit ${child.status}):\n${child.stderr}`);
        observed = JSON.parse(raw);
        assert.equal(observed.crashed, undefined, observed.crashed);
    });

    it('imports the file and restores it without a failed or skipped store', () => {
        assert.deepEqual(observed.imported, { ok: true, error: null, errors: [] });
        assert.equal(observed.restore?.error, undefined);
        assert.equal(observed.restore?.success, true);
        // `_backup_notices` is the only key a restore may skip, and this backup has none.
        assert.deepEqual(observed.restore?.skippedPreferenceKeys, []);
    });

    it('brings the conversation back with its screenshot, stored as an image file', () => {
        assert.deepEqual(observed.conversations.map(c => c.id), [CONVERSATION.id]);
        const [conversation] = observed.conversations;
        assert.deepEqual(conversation.messages.map(m => m.text), CONVERSATION.messages.map(m => m.text));
        assert.deepEqual(conversation.messages.find(m => m.id === 'msg-user')?.images, [CHART_IMAGE]);
        assert.ok(observed.files.some(k => k.startsWith('images/')), 'the screenshot has no image file');
        assert.ok(observed.profileFile && !observed.profileFile.includes(CHART_IMAGE),
            'the restored profile file carries the image inline');
    });

    it('brings every chat session back to the dock, the screenshot as its omitted-image stub', () => {
        assert.deepEqual(observed.sessions.map(s => s.id).sort(), [...observed.sessionIdsExpected as string[]].sort());
        for (const expected of CHAT_SESSIONS) {
            const got = observed.sessions.find(s => s.id === expected.id);
            assert.deepEqual(got?.entries.map(e => e.text), expected.entries.map(e => e.text), `session ${expected.id}`);
        }
        const shot = observed.sessions.find(s => s.id === 's-image')?.entries.find(e => e.id === 'e-1');
        // A backup carries no session image bytes (ExportService › stripChatSessionImages);
        // the stub is what tells the trader one was there.
        assert.equal(shot?.image, null);
        assert.deepEqual(shot?.imageOmitted, { bytes: SESSION_IMAGE.length, mime: 'image/jpeg' });
    });

    it('puts every raw-listed key back in localStorage, byte for byte', () => {
        assert.deepEqual(observed.rawLocalStorage, RAW_KEYS);
        assert.equal(observed.activeUser, USER);
        assert.equal(observed.activeSession, 's-text');
        assert.deepEqual(observed.signalIds, ['sig-1']);
    });

    it('puts the notebook back in the file store', () => {
        assert.equal(observed.notebook, NOTEBOOK_VALUE);
    });
});

describe('restoring the file on the SAME desktop', () => {
    it('keeps the screenshot the live chat session still holds', async () => {
        const { importBackupFromText, restoreBackup } = await backups();
        const imported = await importBackupFromText(backupText);
        assert.ok(imported.ok && imported.metadata, imported.error);
        const restored = await restoreBackup(imported.metadata.id);
        assert.equal(restored.success, true, restored.error);

        const file = machine.files.get(`prefs/${chatSessionsKey().replace(' ', '-20')}`);
        assert.ok(file, 'the chat sessions file is gone');
        const sessions = JSON.parse(file) as typeof CHAT_SESSIONS;
        const shot = sessions.find(s => s.id === 's-image')?.entries.find(e => e.id === 'e-1');
        assert.equal(shot?.image, SESSION_IMAGE);
    });
});
