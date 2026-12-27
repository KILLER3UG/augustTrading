/**
 * Stores the chart pictures of messages apart from the profile, so that saving a profile stays fast.
 * - Desktop: one file per message, `images/<conversation>/<message>`. Elsewhere: the IndexedDB database
 * `august-msg-images`.
 * - If a file is missing, the picture is looked up once in IndexedDB and written to the file. Older pictures are there.
 * - A picture must never be lost. Success is reported only after it is really stored, and only then does dbService take
 * it out of the profile. Otherwise it stays in the profile.
 */

import { desktopStore, hash32, type DesktopStoreBridge } from './desktopFileStore';

const DB_NAME = 'august-msg-images';
const STORE_NAME = 'images';
const KEY_SEP = '__';
/** Desktop file-store root: `images/<escaped-conversation>/<escaped-message>`. */
const FILE_ROOT = 'images';
/** The file store refuses a path segment longer than this (crates/august-runtime/src/store.rs). */
const SEGMENT_MAX = 120;

export interface StoredMessageImages {
  key: string; // `${conversationId}${KEY_SEP}${messageId}`
  images: string[];
  updatedAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;
// Pictures already read, at most 100. The one used longest ago goes first. A Map keeps the order of insertion, so
// reading one puts it back at the end.
const SESSION_CACHE_CAP = 100;
const sessionCache = new Map<string, string[] | null>();

// A short mark per picture, so that an unchanged one isn't written again with every save. It is the first and last 64
// characters plus the length, not a real hash, which is enough for pictures. There is one entry per stored message at
// most, so no limit is needed.
const FINGERPRINT_HEAD_TAIL = 64;
const writeFingerprints = new Map<string, string>();

const fingerprintImages = (images: string[]): string => {
    const joined = images.join('\u0000');
    const len = joined.length;
    if (len <= FINGERPRINT_HEAD_TAIL * 2) return `${len}:${joined}`;
    return `${len}:${joined.slice(0, FINGERPRINT_HEAD_TAIL)}:${joined.slice(-FINGERPRINT_HEAD_TAIL)}`;
};

const cacheSet = (key: string, value: string[] | null): void => {
  if (sessionCache.has(key)) sessionCache.delete(key);
  sessionCache.set(key, value);
  while (sessionCache.size > SESSION_CACHE_CAP) {
    const oldest = sessionCache.keys().next().value;
    if (oldest === undefined) break;
    sessionCache.delete(oldest);
  }
};

const cacheGet = (key: string): string[] | null | undefined => {
  if (!sessionCache.has(key)) return undefined;
  const value = sessionCache.get(key) ?? null;
  // Re-insert so this key becomes the most-recently-used.
  sessionCache.delete(key);
  sessionCache.set(key, value);
  return value;
};

const makeKey = (conversationId: string, messageId: string): string =>
  `${conversationId}${KEY_SEP}${messageId}`;

const conversationRange = (conversationId: string): IDBKeyRange =>
  IDBKeyRange.bound(`${conversationId}${KEY_SEP}`, `${conversationId}${KEY_SEP}\uffff`);

/**
 * Forgets a conversation's pictures and marks. Without this, the same pictures would not be written again after an undo
 * or a restore.
 */
const purgeConversationSessionState = (conversationId: string): void => {
  const prefix = `${conversationId}${KEY_SEP}`;
  for (const key of [...sessionCache.keys()]) {
    if (key.startsWith(prefix)) sessionCache.delete(key);
  }
  for (const key of [...writeFingerprints.keys()]) {
    if (key.startsWith(prefix)) writeFingerprints.delete(key);
  }
};

// Files on the desktop

/**
 * Makes a name safe for a file: every character outside `[A-Za-z0-9._]` becomes `-<hex>`, also the "-" itself, so two
 * names never become the same. "--" can't occur, so it marks an empty or a cut name.
 */
const escapeSegment = (raw: string): string => {
  const escaped = raw.replace(/[^A-Za-z0-9._]/g, ch => `-${ch.codePointAt(0)!.toString(16)}`);
  if (!escaped) return '--';
  if (escaped === '.' || escaped === '..') return `--${escaped}`;
  if (escaped.length <= SEGMENT_MAX) return escaped;
  return `${escaped.slice(0, SEGMENT_MAX - 10)}--${hash32(escaped)}`;
};

const fileKeyFor = (conversationId: string, messageId: string): string =>
  `${FILE_ROOT}/${escapeSegment(conversationId)}/${escapeSegment(messageId)}`;

const conversationFilePrefix = (conversationId: string): string =>
  `${FILE_ROOT}/${escapeSegment(conversationId)}`;

/** A stored row read back from a file: the record, a bare image array, or
 *  garbage. `fallbackKey` names the row when the payload did not carry one. */
const parseStoredRow = (raw: string | null | undefined, fallbackKey: string): StoredMessageImages | undefined => {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    const row = (Array.isArray(value) ? { images: value } : value) as Partial<StoredMessageImages> | null;
    const images = Array.isArray(row?.images) ? row.images.filter((x): x is string => typeof x === 'string') : [];
    if (images.length === 0) return undefined;
    return {
      key: typeof row?.key === 'string' && row.key ? row.key : fallbackKey,
      images,
      updatedAt: typeof row?.updatedAt === 'number' ? row.updatedAt : 0,
    };
  } catch {
    return undefined;
  }
};

const readFileRow = async (
  store: DesktopStoreBridge,
  fileKey: string,
  fallbackKey: string,
): Promise<StoredMessageImages | undefined> => {
  try {
    const res = await store.read(fileKey);
    if (!res.ok || res.value == null) return undefined;
    return parseStoredRow(res.value, fallbackKey);
  } catch {
    return undefined;
  }
};

const writeFileRow = async (
  store: DesktopStoreBridge,
  fileKey: string,
  key: string,
  images: string[],
): Promise<boolean> => {
  try {
    const res = await store.write(
      fileKey,
      JSON.stringify({ key, images, updatedAt: Date.now() } satisfies StoredMessageImages),
    );
    return res.ok;
  } catch {
    return false;
  }
};

/** Remove every file of the given conversations. Best-effort: a failed
 *  remove only leaks bytes. The prefix is matched WITH its separator so
 *  conversation `c1` never deletes conversation `c1x`. */
const removeConversationFiles = async (store: DesktopStoreBridge, conversationIds: string[]): Promise<void> => {
  if (!store.list) return;
  try {
    for (const id of conversationIds) {
      const prefix = conversationFilePrefix(id);
      const listed = await store.list(prefix);
      for (const fileKey of listed.ok ? listed.keys ?? [] : []) {
        if (!fileKey.startsWith(`${prefix}/`)) continue;
        await store.remove(fileKey);
      }
    }
  } catch {
    /* best-effort GC */
  }
};

// IndexedDB

const openDb = (): Promise<IDBDatabase> => {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB unavailable'));
  if (dbPromise) return dbPromise;
  // Local const so the explicit type survives flow analysis (the catch
  // closure reassigns the module-level dbPromise to null).
  const promise: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((err: unknown): never => {
    // Never cache a rejected promise: a transient failure would poison every
    // later access. Reset so the next call retries.
    dbPromise = null;
    throw err;
  });
  dbPromise = promise;
  return promise;
};

/** One row from IndexedDB, or undefined when it is absent or unusable. */
const readIndexedRow = async (key: string): Promise<string[] | undefined> => {
  try {
    const db = await openDb();
    const row = await new Promise<StoredMessageImages | undefined>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result as StoredMessageImages | undefined);
      req.onerror = () => resolve(undefined);
    });
    return row?.images?.length ? row.images : undefined;
  } catch {
    return undefined;
  }
};

/** Every row of one conversation from IndexedDB. */
const readIndexedConversation = async (conversationId: string): Promise<StoredMessageImages[]> => {
  try {
    const db = await openDb();
    return await new Promise<StoredMessageImages[]>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll(conversationRange(conversationId));
      req.onsuccess = () => resolve((req.result as StoredMessageImages[]) || []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
};

/** Delete the legacy IndexedDB rows of the given conversations in one
 *  transaction. Kept in step with the file GC: a row left behind would be
 *  re-migrated by the one-time fallback and resurrect deleted images. */
const deleteIndexedConversations = async (conversationIds: string[]): Promise<void> => {
  if (typeof indexedDB === 'undefined' || conversationIds.length === 0) return;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const id of conversationIds) store.delete(conversationRange(id));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    /* best-effort GC */
  }
};

// For other files

/**
 * Store one message's images. Returns true only after the durable write committed.
 */
export const putMessageImages = async (
  conversationId: string,
  messageId: string,
  images: string[]
): Promise<boolean> => {
  if (!conversationId || !messageId || images.length === 0) return true;
  const key = makeKey(conversationId, messageId);
  const fingerprint = fingerprintImages(images);
  // Already stored in this session, so nothing to do.
  if (writeFingerprints.get(key) === fingerprint) {
    cacheSet(key, images); // keep the read cache warm (LRU may have evicted)
    return true;
  }
  const store = desktopStore();
  if (store) {
    const written = await writeFileRow(store, fileKeyFor(conversationId, messageId), key, images);
    // Not stored: the caller keeps the pictures in the profile and tries again.
    if (!written) return false;
    writeFingerprints.set(key, fingerprint);
    cacheSet(key, images);
    return true;
  }
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put({ key, images, updatedAt: Date.now() } as StoredMessageImages);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    writeFingerprints.set(key, fingerprint);
    cacheSet(key, images);
    return true;
  } catch {
    return false;
  }
};

/**
 * Read one message's images (session cache first, then the durable store).
 * Returns undefined when nothing was ever stored for this key.
 */
export const getMessageImages = async (
  conversationId: string,
  messageId: string
): Promise<string[] | undefined> => {
  if (!conversationId || !messageId) return undefined;
  const key = makeKey(conversationId, messageId);
  const cached = cacheGet(key);
  if (cached !== undefined) return cached ?? undefined;
  const store = desktopStore();
  if (store) {
    const row = await readFileRow(store, fileKeyFor(conversationId, messageId), key);
    if (row?.images.length) {
      cacheSet(key, row.images);
      writeFingerprints.set(key, fingerprintImages(row.images));
      return row.images;
    }
    // One-time migration from the pre-file IndexedDB row.
    const legacy = await readIndexedRow(key);
    if (legacy) {
      const written = await writeFileRow(store, fileKeyFor(conversationId, messageId), key, legacy);
      cacheSet(key, legacy);
      // Only a committed file write may be fingerprinted: otherwise the next
      // save would short-circuit on a durable copy that does not exist.
      if (written) writeFingerprints.set(key, fingerprintImages(legacy));
      return legacy;
    }
    cacheSet(key, null);
    return undefined;
  }
  const images = await readIndexedRow(key);
  cacheSet(key, images ?? null);
  // Seed the fingerprint from the row itself, so the next unchanged save
  // short-circuits even after a fresh page load.
  if (images) writeFingerprints.set(key, fingerprintImages(images));
  return images;
};

/**
 * Read all stored images for one conversation (batch rehydration).
 * Returns messageId → images.
 */
export const getConversationImages = async (
  conversationId: string
): Promise<Record<string, string[]>> => {
  const result: Record<string, string[]> = {};
  if (!conversationId) return result;
  const store = desktopStore();
  if (store) {
    const prefix = conversationFilePrefix(conversationId);
    const listed: { ok: boolean; keys?: string[] } = store.list
      ? await store.list(prefix).catch(() => ({ ok: false as const }))
      : { ok: false };
    const fileKeys = listed.ok && Array.isArray(listed.keys)
      ? listed.keys.filter(k => k.startsWith(`${prefix}/`))
      : [];
    const seen = new Set<string>();
    for (const fileKey of fileKeys) {
      const row = await readFileRow(
        store,
        fileKey,
        makeKey(conversationId, fileKey.slice(prefix.length + 1)),
      );
      if (!row?.images.length) continue;
      const messageId = row.key.startsWith(`${conversationId}${KEY_SEP}`)
        ? row.key.slice(conversationId.length + KEY_SEP.length)
        : row.key;
      result[messageId] = row.images;
      seen.add(messageId);
      cacheSet(row.key, row.images);
      writeFingerprints.set(row.key, fingerprintImages(row.images));
    }
    // One-time migration from the pre-file IndexedDB rows, only when the file
    // listing SUCCEEDED: a failed list would make the legacy rows look absent
    // and overwrite newer files with stale copies.
    if (listed.ok) {
      for (const row of await readIndexedConversation(conversationId)) {
        if (!row?.images?.length) continue;
        const messageId = row.key.slice(conversationId.length + KEY_SEP.length);
        if (seen.has(messageId)) continue;
        result[messageId] = row.images;
        await writeFileRow(store, fileKeyFor(conversationId, messageId), row.key, row.images);
        cacheSet(row.key, row.images);
        writeFingerprints.set(row.key, fingerprintImages(row.images));
      }
    }
    return result;
  }
  for (const row of await readIndexedConversation(conversationId)) {
    if (!row?.images?.length) continue;
    const messageId = row.key.slice(conversationId.length + KEY_SEP.length);
    result[messageId] = row.images;
    cacheSet(row.key, row.images);
    writeFingerprints.set(row.key, fingerprintImages(row.images));
  }
  return result;
};

// Deleting. dbService calls these when conversations or a whole trader are deleted.

/** Deletes all pictures of one conversation. If that fails, files stay behind, but nothing breaks. */
export const deleteMessageImages = async (conversationId: string): Promise<void> => {
  if (!conversationId) return;
  purgeConversationSessionState(conversationId);
  const store = desktopStore();
  if (store) await removeConversationFiles(store, [conversationId]);
  await deleteIndexedConversations([conversationId]);
};

/** The same for several conversations at once. */
export const deleteMessageImagesForConversations = async (conversationIds: string[]): Promise<void> => {
  const ids = [...new Set(conversationIds.filter(Boolean))];
  if (ids.length === 0) return;
  for (const id of ids) purgeConversationSessionState(id);
  const store = desktopStore();
  if (store) await removeConversationFiles(store, ids);
  await deleteIndexedConversations(ids);
};
