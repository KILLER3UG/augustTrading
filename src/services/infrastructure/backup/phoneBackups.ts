/**
 * Backups as files on a phone. Each has three: `<user>_<id>.json` with the profile, `.meta.json` for the list, and
 * `.prefs.json` with the settings.
 */

import { safeName, type BackupMetadata, type BackupStore } from './backup';

const FOLDER = 'AugustBackups';

/** Loaded on use: it isn't there in the browser and in tests. */
const filesystem = async () => {
    const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
    const at = (name: string) => ({ path: `${FOLDER}/${name}`, directory: Directory.Documents });
    return {
        names: async (): Promise<string[]> =>
            (await Filesystem.readdir({ path: FOLDER, directory: Directory.Documents })).files.map(f => f.name),
        // The encoding must be named, or Capacitor takes the text for base64 and fails.
        read: async (name: string): Promise<string> => {
            const { data } = await Filesystem.readFile({ ...at(name), encoding: Encoding.UTF8 });
            return typeof data === 'string' ? data : new TextDecoder().decode(await data.arrayBuffer());
        },
        write: (name: string, data: string) => Filesystem.writeFile({ ...at(name), data, encoding: Encoding.UTF8 }),
        remove: (name: string) => Filesystem.deleteFile(at(name)),
        makeFolder: async (): Promise<void> => {
            try {
                await Filesystem.mkdir({ path: FOLDER, directory: Directory.Documents, recursive: true });
            } catch (error) {
                const message = String((error as { message?: unknown } | null | undefined)?.message || '');
                if (!message.toLowerCase().includes('exist')) throw error;
            }
        },
    };
};

export const phoneBackups: BackupStore = {
    list: async username => {
        const files = await filesystem();
        const names = (await files.names()).filter(n => n.startsWith(`${safeName(username)}_`) && n.endsWith('.meta.json'));
        const found: BackupMetadata[] = [];
        for (const name of names) {
            try {
                const metadata = JSON.parse(await files.read(name)) as BackupMetadata;
                // The file name isn't enough: "bob" also starts "bob_2".
                if (metadata.username === username) found.push(metadata);
            } catch (error) {
                console.warn(`[BackupService] Could not read ${name}:`, error);
            }
        }
        return found;
    },
    read: async id => {
        const files = await filesystem();
        const name = (await files.names()).find(n => n.endsWith(`${id}.json`));
        if (!name) return null;
        const base = name.replace('.json', '');
        const profile = await files.read(name);
        const metadata: Partial<BackupMetadata> = await files.read(`${base}.meta.json`).then(JSON.parse).catch(() => ({}));
        return {
            username: metadata.username || '',
            timestamp: metadata.timestamp || new Date().toISOString(),
            profile,
            preferences: await files.read(`${base}.prefs.json`).catch(() => null),
        };
    },
    add: async ({ profile, preferences, ...metadata }) => {
        const files = await filesystem();
        await files.makeFolder();
        const base = `${safeName(metadata.username)}_${metadata.id}`;
        await files.write(`${base}.json`, profile);
        await files.write(`${base}.meta.json`, JSON.stringify(metadata));
        if (preferences) await files.write(`${base}.prefs.json`, preferences);
    },
    remove: async id => {
        const files = await filesystem();
        // With the dot, because "backup-bob-1000" is also the start of "backup-bob-10000".
        for (const name of (await files.names()).filter(n => n.includes(`${id}.`))) await files.remove(name);
    },
};
