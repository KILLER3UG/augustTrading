/**
 * The live chats behind the Chart AI dock and the Chat page.
 *
 * They live outside React, so an answer goes on when the trader leaves the page and is still there when they come back.
 * Only Stop, deleting the chat or a switch of the user ends it. This file only puts the parts together, so that a caller
 * can write `chatStore.mutate(...)`.
 */

export { addSession, bindConversation, isConversationEmptyInStore, removeSession, resetForUserSwitch, setActiveId, __resetForTests, type BindConversationOpts } from './liveChats/openAndClose';
export { flushEphemeral } from './liveChats/streaming';
export { getSidebarMetaSnapshot, getSnapshot, mutate, mutateEphemeral, subscribe, subscribeSidebarMeta } from './liveChats/changes';
export * from './liveChats/activeChat';
export * from './liveChats/runs';
export { consumePendingSlashCommand, queueHarnessSignal, queuePendingSlashCommand, takeHarnessSignals } from './liveChats/signals';
export * from './liveChats/tradesInChat';
export type { OpenTradeRow } from './chatSessionTypes';
export type * from './chatStoreTypes';
