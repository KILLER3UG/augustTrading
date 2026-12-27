// AI providers

/**
 * How a request is built:
 * - chat_completions: OpenAI and most others
 * - messages: Anthropic
 * - responses: OpenAI's Responses API
 * - google: Gemini
 * - local_cli: a program on this computer (claude, codex, gemini), desktop only
 */
export type ApiFormat = 'chat_completions' | 'messages' | 'responses' | 'google' | 'local_cli';

/** These formats have real tool calls. The others write them as text. */
export const hasNativeTools = (format: ApiFormat): boolean => format === 'chat_completions' || format === 'messages';

/**
 * How hard the model should think. 'off' asks it not to, 'auto' leaves it to the task. The type is here because
 * messages store it; the rules are in services/providers/reasoningControls.ts.
 */
export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'max' | 'auto';

/** Which kind of thinking setting was sent. 'none' means nothing was sent, and the reason says why. */
export type WireAuditRoute =
    | 'xai-effort'
    | 'openai-effort'
    | 'glm-thinking'
    | 'deepseek-thinking'
    | 'custom-effort'
    | 'anthropic-thinking'
    | 'responses-effort'
    | 'gemini-thinking'
    | 'none';

/** One entry per call: what was sent and why. Stored with the answer, so that a missing trace can be explained later. */
export interface WireAuditEntry {
    /** Which capability route was applied ('none' = fail-closed no-op). */
    route: WireAuditRoute;
    /** The harness effort tier that drove the translation. */
    effort: ReasoningEffort;
    /** Machine-readable outcome — the runStats / known-answer-probe substrate. */
    applied: boolean;
    /** Human-readable reason (surfaced in the DebateRunLog budget lines). */
    reason: string;
}

/** Retry posture for transient provider errors (429 / 5xx / network). */
export type ProviderRetryPolicy = 'default' | 'aggressive' | 'off';

/** One effort-tier → wire-value mapping on a model override. */
export interface ModelReasoningLevel {
  /** User-facing effort tier key (e.g. 'low', 'medium', 'high', 'max'). */
  level: string;
  /** Exact value sent over the wire for that tier (e.g. 'low', 'medium', 'high'). */
  apiValue: string;
}

/** Explicit modality flags for a model catalog entry. */
export interface ModelInputTypes {
  text: boolean;
  image: boolean;
}

/** Adaptive prompt profile for a model ('auto' resolves from model metadata/context). */
export type PromptProfile = 'auto' | 'reasoning' | 'standard' | 'compact_local';

/** Concrete prompt profile after resolving 'auto'. */
export type EffectivePromptProfile = Exclude<PromptProfile, 'auto'>;

export type ModelReadinessGrade = 'desk_ready' | 'caution' | 'unreliable';

export interface ModelReadinessCheckResult {
  id: string;
  ok: boolean;
  detail: string;
}

export interface ModelReadinessBenchmark {
  scorePct: number;
  passed: number;
  total: number;
  avgLatencyMs: number;
  grade: ModelReadinessGrade;
  checks: ModelReadinessCheckResult[];
  testedAt: string;
}

/** Settings for a single model. All optional. */
export interface ModelOverride {
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputTypes?: ModelInputTypes;
  reasoningEnabled?: boolean;
  reasoningLevels?: ModelReasoningLevel[];
  supportsTools?: boolean;
  isFree?: boolean;
  promptProfile?: PromptProfile;
  readinessBenchmark?: ModelReadinessBenchmark;
}

/** One model row in a provider's fetched or customized catalog. */
export interface ModelCatalogEntry extends ModelOverride {
  id: string;
}

/** One provider. Built-in ones (`isBuiltIn`) can't be deleted. */
export interface ProviderConfig {
  id: string;                    // Unique ID (e.g., 'gemini', 'custom-1720000000')
  name: string;                  // Display name (e.g., 'Gemini', 'My Local LLM')
  apiKey: string;                // User-entered API key; encrypted at rest on Electron when safeStorage is available
  /**
   * The key is stored without encryption, because this computer has no keyring or this is the web version. The editor
   * shows it.
   */
  apiKeyPlaintext?: boolean;
  baseUrl: string;               // API base URL (e.g., 'https://api.openai.com/v1')
  apiFormat: ApiFormat;          // Which API format to use
  isEnabled: boolean;            // Whether this provider is active
  isBuiltIn: boolean;            // true = default provider, false = user-added
  models: string[];              // Available model IDs (saved catalog order)
  selectedModel: string;         // Currently selected model ID
  /** Optional per-model capability & display overrides keyed by model ID. */
  modelOverrides?: Record<string, ModelOverride>;
  /** Optional transient-error retry policy (defaults to `'default'`). */
  retryPolicy?: ProviderRetryPolicy;
  /** Optional preset slug ('openrouter' | 'deepseek' | ... | 'custom'). */
  providerPreset?: string;
  /** Models included when Ensemble mode is enabled (maximum three total). */
  /** Optional USD per 1k prompt tokens for run cost estimates. */
  inputUsdPer1k?: number;
  /** Optional USD per 1k completion tokens for run cost estimates. */
  outputUsdPer1k?: number;
  /**
   * Can this provider think (Anthropic format)? undefined: decide by the model's name. true: always ask for it. false:
   * never, for older models that refuse it.
   */
  thinkingCapable?: boolean;
  /**
   * The context window in tokens, set by the trader. It wins over everything else, so a small number makes chats get
   * shortened earlier.
   */
  contextWindowTokens?: number;
  /**
   * What the provider says about each model's window. Only shown in Settings: it never makes the limit smaller (see
   * utils/contextWindow.resolveContextWindow).
   */
  modelContextWindows?: Record<string, number>;
  /**
   * Can this provider force an answer into a JSON schema? undefined: decide by the host. true: always ask. false:
   * never. If it refuses, simpler formats are tried.
   */
  jsonSchemaCapable?: boolean;
}

/**
 * Labels for API format dropdown display
 */
export const API_FORMAT_LABELS: Record<ApiFormat, string> = {
  chat_completions: 'Chat completions (/chat/completions)',
  messages: 'Messages (/v1/messages)',
  responses: 'Responses (/responses)',
  google: 'Google Gemini (generateContent)',
  local_cli: 'Local CLI subscription (desktop)',
};

export const parseApiFormat = (value: unknown): ApiFormat => {
  if (value === 'messages' || value === 'responses' || value === 'google' || value === 'chat_completions' || value === 'local_cli') {
    return value;
  }
  return 'chat_completions';
};

/**
 * What a refresh of the models did: who answered, who failed, what is new, what was removed and what was kept. A
 * provider that sent only part of its list loses nothing. The menu builds its status line from this.
 */
export interface ModelRefreshOutcome {
  successes: number;
  failed: number;
  freshCount: number;
  removed: string[];
  keptByHand: string[];
  cutOff: number;
}

/** The refresh from a model menu. Without a result the menu says "Up to date". */
export type RefreshModelsFn = () => Promise<ModelRefreshOutcome | void>;
