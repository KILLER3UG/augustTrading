import { Conversation, MessageRole } from '../types';
import { getHarnessSettings } from './harnessSettings';

/** The leverage of old trades that didn't store it. Never use it for a new one. */
export const LEGACY_LEVERAGE = 100;

/** The trader's leverage for a NEW session or ticket. */
export const defaultLeverage = (): number => getHarnessSettings().defaultLeverage;

export const createNewConversation = (): Conversation => {
  return {
    id: `conv-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
    timestamp: Date.now(),
    // A new conversation is empty.
    messages: [],
    ocrModel: '',               // Set once a vision provider is configured
    moderatorProviderId: '',     // Set once providers are configured (defaults to first ready provider)
    moderatorModel: '',
    leverage: defaultLeverage(), // The trader's setting, not an app-wide 100×
  };
};

/** A session with no messages — the blank "new conversation" state. */
export const isEmptyConversation = (conv: Conversation): boolean =>
  (conv.messages ?? []).length === 0;

/**
 * Did nothing here get an answer? Then the next message can reuse the conversation. One real answer, or one still
 * arriving, makes it count.
 */
const isFailedOnlyConversation = (conv: Conversation): boolean => {
  const msgs = conv.messages ?? [];
  if (msgs.length === 0) return false;
  return msgs.every(m =>
    m.role === MessageRole.USER
    || (!!m.error && !m.isStreaming));
};

/** Blank OR failed-only — the two thread shapes a send may reuse. */
export const isThrowawayConversation = (conv: Conversation): boolean =>
  isEmptyConversation(conv) || isFailedOnlyConversation(conv);

/** An empty conversation to use instead of a new one: the open one if it is empty, else the newest, else null. */
export const findReusableEmptyConversation = (
  conversations: Conversation[],
  activeId: string | null | undefined,
): Conversation | null => {
  const active = conversations.find(c => c.id === activeId);
  if (active && isEmptyConversation(active)) return active;
  return conversations.find(c => c.id !== activeId && isEmptyConversation(c)) ?? null;
};

/** The same for sending, where one with only failed answers can be reused too. Ctrl+N uses only empty ones. */
export const findReusableThrowawayConversation = (
  conversations: Conversation[],
  activeId: string | null | undefined,
): Conversation | null => {
  const active = conversations.find(c => c.id === activeId);
  if (active && isThrowawayConversation(active)) return active;
  return conversations.find(c => c.id !== activeId && isThrowawayConversation(c)) ?? null;
};
