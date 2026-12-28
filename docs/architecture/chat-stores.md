# The two chat stores

The Chart AI dock keeps its conversations in two keys, and they are different kinds of value:

| Key | Shape | What it is |
|---|---|---|
| `trade_chat_sessions_v1_<user>` | JSON array of `ChatSession` | the transcripts, titles, chart setup and composer choices |
| `trade_chat_active_v1_<user>` | one plain string | the id of the dock session last shown — a restore **cache** |

Five modules split the work. `src/services/trade/chatStore.ts` is the in-memory singleton that
owns both keys at runtime and survives a surface switch (its parts are in `src/services/trade/liveChats/`); `src/services/trade/chatSessions.ts`
loads and saves the sessions; `src/services/trade/chatSessionTypes.ts` declares their shape;
`src/services/trade/chatSessionLimits.ts` owns the bounds; and
`src/services/trade/activeConversationPointer.ts` is the only module that names the active key.

The sessions key goes through `src/services/infrastructure/storeBackend.ts`: on desktop the bytes
are JSON files under `<userData>/store/prefs/` (via `writeStore` / `readStore`, with the key
escaped by `fileKeyFor`), and on web they are `localStorage`. A pre-existing `localStorage` copy is
copied to the file once on first read; it is never moved. The active key is different: it is a
plain `localStorage` string read and written by `activeConversationPointer.ts`, which is why backup
carries it as a raw-string envelope rather than a JSON store.

## `trade_chat_sessions_v1_<user>`

### What it holds

The key is produced by `storageKey` in `src/services/trade/chatSessions.ts`. Its value is an array
of `ChatSession`:

- **Session fields** — `id`, `title`, `titleSource`, `createdAt`, `updatedAt`, `entries`, `kind`
  (`solo` | `panel` | `group`), `panelModels`, `botId`, `groupId`, `conversationId`, `symbol`,
  `interval`, `effort`, `soloModel`, `memoryOff`.
- **Entry fields** (`StoredChatEntry`) — `id`, `role` (`user` | `ai`), `text`, `tools`, `speaker`,
  `reasoning`, `wireAudit`, `error`, `actions`, `image`, `notice`, `at`, `workedMs`, `toolIds`,
  `effort`, `interrupted`.
- **Runtime-only fields** — `openTrades` and `loggedTradeIds` exist on the live `LiveSession` but
  are stripped before every write; a reload has no live trade state.

`loadSessions` is the reader and it rebuilds every session field explicitly. That is why a new
**entry** field survives a reload for free (the entry sanitizer spreads `...e`) while a new
**session** field must be added to the rebuild or it is stripped on the next write. Pin state is
therefore kept in its own `conversation_pins_v1:<user>` key, not on the session row.

### Who writes and reads it

- **Writer:** `saveSessions`, called only from `chatStore`. The store debounces a save 400 ms after
  a change (`emit` → `schedulePersist`), drops entries still marked `streaming`, strips the runtime
  proposal/card fields, and writes the last active id through `writeActiveSessionCache` on the same
  debounce. `persistInterrupted` runs on `visibilitychange`/`beforeunload` and writes partial text
  as `interrupted` rows instead of losing a whole run.
- **Readers:** `loadSessions` (used by `chatStore.rehydrate` and `storedSessionBindings`),
  `primeChatSessions` (awaited before the first paint in `src/index.tsx` and again by the profile
  loader), and `entriesForSession` / `liveEntryFromMessage` in `src/services/trade/chatThread.ts`, which project App `Message` rows into
  the dock's shape so both homes read one thread.
- **Backup/restore:** `ExportService` writes and reads the key through its raw-localStorage sweep.

### Bounds

The store is bounded on **both** count and bytes, and trimming never raises a ceiling to make a
write fit.

| Bound | Owner |
|---|---|
| `MAX_SESSIONS` = 12 | `src/services/trade/chatSessionLimits.ts` |
| `MAX_PINNED_SESSIONS` = 10 | `src/services/trade/chatSessionLimits.ts` |
| `MAX_STORED_CHARS` = 3,500,000 (browser) | `src/services/trade/chatSessionLimits.ts` |
| `storedCharsBudget()` = 24,000,000 on `desktop-files` | `src/services/trade/chatSessionLimits.ts` |
| `MAX_IMAGE_CHARS` = 1,200,000 per entry image | `src/services/trade/chatSessionLimits.ts` |
| `PANEL_MAX_MODELS` = 5, `TITLE_MAX` = 36, actions ≤ 50 per entry | `src/services/trade/chatSessions.ts` |

There is deliberately **no** per-chat entry cap and no reasoning-text cut (owner ruling
2026-10-27, "store everything"). `saveSessions` applies, in order:

1. **Count, pin-aware** (`fitToMaxSessions`) — pinned sessions survive up to the pin cap, filled
   out with the newest unpinned ones. A pin that does not fit is returned in
   `SessionSaveNotice.pinsDropped`.
2. **Bytes** (`fitToByteBudget`) — oldest screenshots first, then the oldest entries of unpinned
   chats down to ten, then whole unpinned chats. If every remaining chat is pinned, the oldest
   pinned entries are shaved as a last resort and reported in `SessionSaveNotice.pinnedTrimmed`.
3. **Failed-write retry** — if the backend refuses the payload, it is retried once with every
   image removed rather than losing the transcript.

Pins are read from `conversation_pins_v1:<user>` and mapped to session ids by
`pinnedSessionIdsFor`.

### Backup and restore

- `trade_chat_sessions_v1` is on `RAW_LOCAL_STORAGE_PREFIXES` and on the restore allow-list
  (`RESTORABLE_PREFERENCE_KEY_PREFIXES`), so both directions are covered.
- Export strips image bytes to an `imageOmitted` stub (`stripChatSessionImages`) so one backup is
  not hundreds of megabytes, and the key has a 32 MiB backup cap in `EXPORT_KEY_CAPS`. An
  over-cap store is left out **with a notice**, never truncated.
- Restore reconciles by session id first (`mergeChatSessionsWithLive`): a live session that still
  carries images keeps its own bytes, missing sessions are added, and an image-less live copy
  accepts the backup's text. After a restore the chat store is re-primed and reset so the next read
  is the restored file, not the pre-import cache.

## `trade_chat_active_v1_<user>`

### What it holds

A plain, unquoted session id. It is **not** JSON, which is why the key needs the raw-string
envelope (below) rather than the JSON sweep. `ACTIVE_SESSION_KEY_PREFIX` and `activeSessionKey` in
`src/services/trade/activeConversationPointer.ts` are the only names for it.

### Who writes and reads it

- **Writer:** `writeActiveSessionCache`, called by `chatStore` when the debounced save fires and
  by `persistInterrupted`.
- **Readers:** `readActiveSessionCache`, called by `chatStore.rehydrate` (to reopen the last
  session) and by `resolveBootActiveConversation`, which consults it only when the durable pointer
  `profile.lastActiveConversationId` does not resolve to a known conversation.
- **Owner:** the durable pointer is the profile field. This key is a cache for cold migration
  (an old backup, a deleted thread), and `resolveActiveConversationPointer` in
  `src/services/trade/activeConversationCore.ts` holds the one rule that merges them: the profile
  pointer wins; the cache is adopted once and then written back through the normal profile save.

### Bounds

One session id string, last write wins. There is nothing to trim.

### Backup and restore

- The key is on `RAW_LOCAL_STORAGE_PREFIXES` and on the restore allow-list.
- Because the value is not JSON, export wraps it in the `RAW_STRING_ENVELOPE`
  (`__augustRawLocalStorageString`) and import unwraps it, writing the exact bare bytes to both
  Preferences and `localStorage`. Without the envelope a mirror would write `"s-1"` where the
  reader expects `s-1`.
- Losing this key costs at most one cold-migration lookup: the profile pointer still opens the
  right conversation. The envelope that carries it is
  `src/services/infrastructure/export/rawStorage.ts` › `RAW_STRING_ENVELOPE`.

## Tests

- `tests/chatByteBudget.test.ts` pins the write-time byte trim: words survive, oldest screenshots
  go first, the newest image stays.
- `tests/chatMemoryAndSearch.test.ts` exercises `chatStore`'s per-chat `memoryOff` lock and
  inheritance through the live store.
