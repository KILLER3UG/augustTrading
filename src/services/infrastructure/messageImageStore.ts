/**
 * messageImageStore.ts
 *
 * Out-of-band storage for chart screenshots (base64 dataURLs) attached to
 * user messages. The profile blob (IndexedDB record / SQLite row) used to
 * carry these images inline, which meant every profile save — including the
 * 15s mid-run heartbeat — re-serialized multi-MB of base64 on the main
 * thread. Moving them here keeps the hot save path small.
 *
 * WHERE. On desktop (`window.electronAPI.store`, Tauri or Electron) one atomic
 * JSON file per message: `images/<escaped-conversation>/<escaped-message>`.
 * Off desktop, the dedicated IndexedDB database (`august-msg-images`). The
 * file store is enumerated by prefix for batch rehydration and conversation
 * GC, so no second index file can drift from the bytes.
 *
 * MIGRATION. A message whose file is missing falls back ONCE to the IndexedDB
 * row and writes it to the file, so images stored before the file store
 * existed are still rehydrated and never dropped.
 *
 * Fail-safe contract: image loss is never acceptable. The store only reports
 * success after the durable write commits; dbService strips images from the
 * profile payload ONLY for keys that stored successfully. On any failure the
 * images stay embedded in the profile (legacy behavior) and are still
 * persisted there.
 *
 * Best-effort like persistentCache: private-mode / quota failures degrade to
 * "not stored" and are reported so the caller can fall back.
 */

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

/** The slice of `window.electronAPI.store` this module uses. */
interface DesktopStoreBridge {
  read: (key: string) => Promise<{ ok: boolean; value?: string | null; error?: string }>;
  write: (key: string, value: string) => Promise<{ ok: boolean; error?: string }>;
  remove: (key: string) => Promise<{ ok: boolean; error?: string }>;
  list?: (prefix: string) => Promise<{ ok: boolean; keys?: string[]; error?: string }>;
}

let dbPromise: Promise<IDBDatabase> | null = null;
// Session cache: saves one IDB round-trip per key on the rehydration path.
// Bounded LRU — the values are base64 image payloads, so an unbounded Map
// grew for the whole session (every image ever viewed stayed resident).
// Map iteration order is insertion order, so re-inserting on read makes the
// first key the least-recently-used one, evictable when the cap is passed.
// Eviction only drops the in-memory mirror; the durable row is untouched.
const SESSION_CACHE_CAP = 100;
const sessionCache = new Map<string, string[] | null>();

// ── Write short-circuit: cheap payload fingerprints ─────────────────────────
// dbService.stripMessageImages re-PUTs every stored image on EVERY heavy
// profile save (1500ms data debounce + 15s mid-run heartbeat) even when the
// images have not changed, re-serializing multi-MB base64 each time. A tiny
// fingerprint per key lets putMessageImages skip the durable round-trip
// when the payload is byte-identical to what this module last committed (or
// last read back — reads seed the map too, so the first save after a reload
// short-circuits as well).
//
// The fingerprint is NOT a cryptographic hash: first + last 64 characters and
// the total length of the joined payload. A false match requires two
// DIFFERENT payloads to agree on head, tail AND length — for real base64
// image data that is vanishingly unlikely, and the failure mode is bounded
// (one stale row until the next actual change re-PUTs).
//
// Eviction: none, deliberately. An entry exists only for a key this module
// has written or read, so the map is bounded above by the rows that actually
// exist in the store (roughly one short string per stored message) — it can
// never grow past the data it mirrors. Deleting keys (the GC below) purges
// their fingerprints, and an LRU here could only lose short-circuits, never
// correctness.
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

/** Drop one conversation's keys from the in-memory mirrors (read cache +
 *  write fingerprints). Called by the GC so a later re-PUT of the SAME
 *  images (undo of a clear-all, restore of a backup) writes fresh instead of
 *  short-circuiting against a fingerprint whose row no longer exists. */
const purgeConversationSessionState = (conversationId: string): void => {
  const prefix = `${conversationId}${KEY_SEP}`;
  for (const key of [...sessionCache.keys()]) {
    if (key.startsWith(prefix)) sessionCache.delete(key);
  }
  for (const key of [...writeFingerprints.keys()]) {
    if (key.startsWith(prefix)) writeFingerprints.delete(key);
  }
};

// ── Desktop file backing ────────────────────────────────────────────────────

const desktopStore = (): DesktopStoreBridge | undefined => {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { electronAPI?: { store?: DesktopStoreBridge } }).electronAPI?.store;
};

/** FNV-1a, 8 hex digits: only ever used to keep a truncated segment unique. */
const hash32 = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
};

/**
 * One path segment the desktop file store will accept: every character
 * outside `[A-Za-z0-9._]` becomes `-<hex>`. Unlike `fileKeyFor` the escape
 * marker itself is escaped, so the mapping is injective (`a b` and `a-20b`
 * cannot collide). `--` is impossible in escaped output, which is why it marks
 * the empty name and a truncated segment.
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

// ── IndexedDB backing ──────────────────────────────────────────────────────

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

// ── Public API ─────────────────────────────────────────────────────────────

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
  // Short-circuit: this exact payload already committed to the store from
  // this session (or was read back from it). Skip the multi-MB put — the
  // heartbeat/debounced saves hit this path on every unchanged image.
  if (writeFingerprints.get(key) === fingerprint) {
    cacheSet(key, images); // keep the read cache warm (LRU may have evicted)
    return true;
  }
  const store = desktopStore();
  if (store) {
    const written = await writeFileRow(store, fileKeyFor(conversationId, messageId), key, images);
    // Record only after the write COMMITTED — a failed write must be retried
    // by the next save, and the caller must keep the images inline.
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
    // Record only after the write COMMITTED — a failed write must be retried
    // by the next save, not short-circuited away.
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

// ── Garbage collection ──────────────────────────────────────────────────────
// The store previously had NO delete path: deleting a conversation (or a
// whole user) removed the profile rows but left every `convId__msgId` blob
// in this database forever. dbService calls these when conversations leave
// the profile — user deletion (after enumerating the conversations first)
// and profile saves whose conversation list no longer carries previously
// stored ids.

/**
 * Delete every stored image row for ONE conversation. Best-effort like the
 * rest of the module: failures resolve (never reject) and only leak, never
 * corrupt. In-memory mirrors (read cache + write fingerprints) are purged
 * first, so a later re-PUT of the same images writes fresh rows.
 */
export const deleteMessageImages = async (conversationId: string): Promise<void> => {
  if (!conversationId) return;
  purgeConversationSessionState(conversationId);
  const store = desktopStore();
  if (store) await removeConversationFiles(store, [conversationId]);
  await deleteIndexedConversations([conversationId]);
};

/**
 * Bulk variant: GC every conversation id (used by profile deletion and by
 * saves that removed several sessions at once). Files are removed per
 * conversation; legacy IndexedDB rows go in ONE transaction.
 */
export const deleteMessageImagesForConversations = async (conversationIds: string[]): Promise<void> => {
  const ids = [...new Set(conversationIds.filter(Boolean))];
  if (ids.length === 0) return;
  for (const id of ids) purgeConversationSessionState(id);
  const store = desktopStore();
  if (store) await removeConversationFiles(store, ids);
  await deleteIndexedConversations(ids);
};
