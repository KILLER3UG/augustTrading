/** What a backup is, and what both places that store them can do. */

export interface BackupMetadata {
    id: string;
    username: string;
    timestamp: string;
    version: number;
    sizeBytes: number;
    conversationCount: number;
    tradeCount: number;
    /** What had to be left out because it was too big. Shown to the trader right after the backup. */
    notices?: string[];
}

/** Both are JSON. Older backups have no preferences. */
export interface BackupContent {
    profile: string;
    preferences?: string | null;
}

export interface BackupStore {
    list: (username: string) => Promise<BackupMetadata[]>;
    read: (id: string) => Promise<(BackupContent & Pick<BackupMetadata, 'username' | 'timestamp'>) | null>;
    add: (backup: BackupMetadata & BackupContent) => Promise<void>;
    remove: (id: string) => Promise<void>;
}

/** For ids and file names. Two traders can get the same one ("a.b" and "a_b"), so never tell them apart by it. */
export const safeName = (username: string): string => username.replace(/[^a-zA-Z0-9_-]/g, '_');

/** An import never pushes out an automatic backup, so its id must show what it is. */
export const IMPORTED_PREFIX = 'imported-';
