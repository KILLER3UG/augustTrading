// Core enumerations and shared primitive types

export enum MessageRole {
  USER = 'user',
  AI = 'ai',
  SYSTEM = 'system',
}

export enum TradeOutcome {
  WIN = 'WIN',
  LOSS = 'LOSS',
  BREAKEVEN = 'BREAKEVEN',
  PENDING = 'PENDING',
  ENTRY_NOT_HIT = 'ENTRY_NOT_HIT', // Entry price was never reached
  SKIPPED = 'SKIPPED',           // User chose not to take the trade
}

/**
 * Provider identity is now a runtime-configured ProviderConfig id (a string).
 * `AIProvider` is kept as a const object of the legacy built-in ids plus a
 * type alias for backward-compatibility with code that still references them.
 * New user-added providers have ids like `prov-<timestamp>`.
 * Everywhere `AIProvider` was used as a type, it is now just `string`.
 */
export const AIProvider = {
  GEMINI: 'gemini',
  DEEPSEEK: 'deepseek',
  ZHIPU: 'zhipu',
  GROQ: 'groq',
  GROQ_NEW: 'groq_new',
  GROQ_ALT2: 'groq_alt2',
  OPENROUTER: 'openrouter',
  OPENAI: 'openai',
  GROK: 'grok',
} as const;

export type AIProvider = (typeof AIProvider)[keyof typeof AIProvider] | string;

/**
 * Display name for a debate speaker. Seat names are runtime-configured (a
 * provider or analyst display name), so any string is a valid speaker; the
 * literals are the reserved control turns the transcript readers test for
 * (`utils/analysisUtils.ts`, `hooks/useWatchAndAutopilot.ts`,
 * `services/learning/periodReviews/modelGrades.ts`). `Record<never, never>` keeps the
 * literals suggested without narrowing the open string.
 */
export type DebateSpeaker =
  | 'Moderator'
  | 'System'
  | 'Trader'
  | (string & Record<never, never>);

// =============================================================================
// ANALYST LENS TYPES - Specialized roles for 3-analyst ensemble debates
// =============================================================================

