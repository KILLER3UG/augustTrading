/**
 * A FRESH desktop machine restoring a backup file through Settings → Data.
 *
 * Run as its own process (`node --import tsx <this> <backup.json> <out.json>`)
 * by `tests/backupRestoreDesktop.test.ts`. A new process is what a new install
 * is: an empty file store, an empty localStorage, and none of the in-memory
 * caches (image write fingerprints, the primed chat snapshot) that would let an
 * in-process "wipe" read the old bytes back out of memory and pass for the
 * wrong reason.
 *
 * It does what the trader does — Import file, then Restore — and then reads
 * every store back through the reader the app uses for it. The parent asserts
 * on the JSON this writes; nothing is asserted here.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { installDesktopMachine } from './desktopMachine';
import { createBackupListIndexedDb } from './backupListIndexedDb';
import { CHAT_SESSIONS, NOTEBOOK_KEY, RAW_KEYS, USER } from './desktopBackupScenario';

const [backupPath, outPath] = process.argv.slice(2);
if (!backupPath || !outPath) throw new Error('usage: restoreOnFreshDesktop <backup.json> <out.json>');

const machine = installDesktopMachine();
(globalThis as unknown as Record<string, unknown>).indexedDB = createBackupListIndexedDb().factory;

const main = async (): Promise<void> => {
    const backups = await import('../../src/services/infrastructure/BackupService');
    const imported = await backups.importBackupFromText(readFileSync(backupPath, 'utf8'));
    const restore = imported.ok && imported.metadata
        ? await backups.restoreBackup(imported.metadata.id)
        : null;

    const { getUserProfile } = await import('../../src/services/infrastructure/dbService');
    const { getActiveUsername } = await import('../../src/utils/activeUser');
    const { primeChatSessions, loadSessions } = await import('../../src/services/trade/chatSessions');
    const { readActiveSessionCache } = await import('../../src/services/trade/activeConversationPointer');
    const { readSignalEvents } = await import('../../src/services/signals/signalLedger');
    const { getPreference } = await import('../../src/services/infrastructure/PreferencesService');

    const profile = await getUserProfile(USER);
    await primeChatSessions(USER);
    const sessions = loadSessions();

    const observed = {
        imported: { ok: imported.ok, error: imported.error ?? null, errors: imported.errors ?? [] },
        restore,
        activeUser: getActiveUsername(),
        conversations: (profile?.conversations ?? []).map(c => ({
            id: c.id,
            messages: c.messages.map(m => ({ id: m.id, text: m.text, images: m.images ?? null })),
        })),
        sessions: sessions.map(s => ({
            id: s.id,
            entries: s.entries.map(e => ({
                id: e.id,
                text: e.text,
                image: e.image ?? null,
                imageOmitted: e.imageOmitted ?? null,
            })),
        })),
        sessionIdsExpected: CHAT_SESSIONS.map(s => s.id),
        activeSession: readActiveSessionCache(USER),
        signalIds: readSignalEvents(USER).map(e => e.id),
        rawLocalStorage: Object.fromEntries(Object.keys(RAW_KEYS).map(k => [k, machine.local.storage.getItem(k)])),
        notebook: await getPreference(NOTEBOOK_KEY),
        files: [...machine.files.keys()].sort(),
        profileFile: [...machine.files.entries()].find(([k]) => k.startsWith('prefs/user_profile_v1_'))?.[1] ?? null,
    };
    writeFileSync(outPath, JSON.stringify(observed));
};

main().catch(err => {
    writeFileSync(outPath, JSON.stringify({ crashed: err instanceof Error ? err.stack ?? err.message : String(err) }));
    process.exitCode = 1;
});
