/**
 * Turns one effort setting ("think hard", "think fast") into the fields each kind of API understands. The choice
 * depends on how a request is built, not on the provider's name.
 * - xAI: `reasoning_effort` low to xhigh. grok-4-fast answers it with a 400, so it gets none.
 * - GLM: `thinking.type` enabled or disabled, and `thinking_effort` as text ("max" is a real value).
 * - DeepSeek: the same `thinking`, plus `reasoning_effort`. Long thinking needs a higher max_tokens.
 * - Anthropic: decided in shared/claudeRequestPolicy.cjs, not here.
 * - OpenAI responses: `reasoning.effort` low, medium or high.
 * - Google: no such setting.
 * An unknown combination changes nothing, and the audit says why. A provider may accept a field and ignore it, so every
 * applied one is logged too.
 * `include_reasoning`, which the transport sets for some gateways, can be in the same request as `thinking`. That is
 * fine.
 */

import type { ProviderConfig, ReasoningEffort, WireAuditEntry } from '../../types/provider';
import type { ChatRequestOptions } from './GenericProviderService';
import { getHarnessSettings } from '../../utils/harnessSettings';
import { classifyReasoningGateway } from '../../../shared/providerRequestPolicy.cjs';

/** The type lives in types/provider.ts because the stored answer carries it too. */
export type { WireAuditEntry, WireAuditRoute } from '../../types/provider';

/**
 * 'auto' changes nothing. 'off' asks the model not to think: Anthropic gets no thinking block, GLM and DeepSeek get
 * `disabled`, the rest get the lowest effort.
 */
export type { ReasoningEffort };

/** How hard each task thinks. */
export const EFFORT_BY_TASK = {
    /** Opening statements. */
    analysis: 'high',
    /** Rebuttals. */
    rebuttal: 'high',
    /** The final verdict, the most important answer of a run. */
    moderatorVerdict: 'max',
    /** Answers of 60 to 100 words. */
    clarification: 'low',
    /** Casual chat / bot 1:1 replies. */
    chat: 'low',
    /** Any turn that can present a trade. The trader's own choice in the composer still wins. */
    tradingDecision: 'high',
    /** Isolated adversarial verifier pass triggered when >= 2 conflict flags fire. */
    adversary: 'high',
    /** A scheduled run that can present a plan. Nobody is watching it decide,
     *  so it gets the top tier in the schedule. */
    automatedTradingDecision: 'max',
    postMortem: 'medium',
    /** Vision/OCR structured extraction. */
    ocr: 'low',
    /** The model must reproduce the document exactly. */
    skillFormat: 'medium',
} as const;

export type EffortTask = keyof typeof EFFORT_BY_TASK;

/** The Fast/Quality switch: 'fast' lowers every task by one step, but never below 'low'. 'auto' stays as it is. */
export type EffortProfile = 'fast' | 'quality';

/** One step lower. Also used when a turn ran out of room while thinking. */
export const stepEffortDown = (e: ReasoningEffort): ReasoningEffort =>
    e === 'max' ? 'high' : e === 'high' ? 'medium' : e === 'medium' ? 'low' : e;

/** The effort a task maps to, with 'auto' passthrough for unknown tasks.
 *  Omitted profile ⇒ the user's stored Fast/Quality dial. */
export const effortForTask = (
    task: EffortTask | string | undefined,
    profile?: EffortProfile,
): ReasoningEffort => {
    const base: ReasoningEffort = task && task in EFFORT_BY_TASK ? EFFORT_BY_TASK[task as EffortTask] : 'auto';
    const p = profile ?? getHarnessSettings().responseEffort;
    return p === 'fast' ? stepEffortDown(base) : base;
};

/**
 * The effort to send for the composer's choice. 'auto' or nothing means the default of the task. Chat and dock both use
 * this.
 */
export const resolveComposerEffort = (effort?: ReasoningEffort, task: EffortTask = 'chat'): ReasoningEffort =>
    effort && effort !== 'auto' ? effort : effortForTask(task);

export interface WireCapabilities {
    /** xAI reasoning_effort route (low/medium/high/xhigh). */
    xaiEffort: boolean;
    /** OpenAI chat_completions reasoning_effort route (low/medium/high for o1/o3-mini). */
    openaiEffort: boolean;
    /** GLM/z-ai thinking object (enabled/disabled) + literal effort values. */
    glmThinking: boolean;
    /** DeepSeek top-level thinking + reasoning_effort. */
    deepseekThinking: boolean;
    /** Anthropic messages shim-owned thinking (budget_tokens). */
    anthropicThinking: boolean;
    /** OpenAI responses reasoning.effort. */
    responsesEffort: boolean;
    /** Generic OpenAI-compatible chat_completions: no vendor route claims
     *  this shape, but a real tier still maps to a plain `reasoning_effort`. */
    genericEffort: boolean;
    /**
     * Whether answers can be forced into a JSON schema. `ProviderConfig.jsonSchemaCapable` wins. On a 400 the caller
     * must fall back to `json_object` and then to plain text.
     */
    jsonSchema: boolean;
}

/** What this provider and model can do, by host and model name. */
export const detectWireCapabilities = (
    config: Pick<ProviderConfig, 'baseUrl' | 'apiFormat' | 'selectedModel' | 'jsonSchemaCapable'>,
): WireCapabilities => {
    const host = `${config.baseUrl || ''}`.toLowerCase();
    const model = `${config.selectedModel || ''}`.toLowerCase();
    const isChat = config.apiFormat === 'chat_completions';
    // A gateway owns its wire shape even when the selected model belongs to a
    // vendor below: OpenRouter/Kilo receive the gateway knob, not the direct
    // vendor's knob. The URL, not provider id/name, makes that decision.
    const gateway = isChat ? classifyReasoningGateway(config.baseUrl) : null;
    // grok-4-fast refuses `reasoning_effort`, the other Grok models take it. The family is kept apart so that a fast
    // model doesn't end up on the generic route.
    const xaiFamily = /x\.?ai|grok/.test(host + model);
    const xaiEffort = !gateway && isChat && xaiFamily && !/fast/.test(model);
    // gpt-5 is OpenAI's reasoning model on this transport and takes the
    // same knob; a proxy that rejects it fails once and the harness pins
    // the route off from the wire lesson, which is the designed path.
    const openaiEffort = !gateway && isChat && (/(?:^|\b|\/)(?:o1|o3|o4)(?:-mini|-preview)?(?::|\b|$)/i.test(model)
        || /(?:^|\/)gpt-5(?:[.-]|$)/i.test(model));
    const glmThinking = !gateway && isChat && /z-ai|zhipu|bigmodel|glm/.test(host + model);
    const deepseekThinking = !gateway && isChat && /deepseek/.test(host + model);
    return {
        xaiEffort,
        openaiEffort,
        glmThinking,
        deepseekThinking,
        anthropicThinking: config.apiFormat === 'messages',
        responsesEffort: config.apiFormat === 'responses',
        // Every other OpenAI-compatible provider gets a plain `reasoning_effort`.
        genericEffort: isChat && (gateway
            ? !(xaiFamily && /fast/.test(model))
            : !xaiFamily && !openaiEffort && !glmThinking && !deepseekThinking),
        jsonSchema: isChat && (
            config.jsonSchemaCapable === undefined
                // Hosts where structured-outputs json_schema is verified.
                ? /api\.openai\.com|openai\.azure\.com|azure-api\.net|x\.ai|xai\.org/.test(host)
                : config.jsonSchemaCapable
        ),
    };
};

export interface ReasoningBodyPatch {
    /** Fields to merge into the request body (empty = fail-closed no-op). */
    patch: Record<string, unknown>;
    audit: WireAuditEntry;
}

/**
 * Routes that a recorded lesson turned off, because the provider refused them. harnessLessons registers this itself,
 * since importing it here would be a circle.
 */
type WireRoutePinChecker = (route: WireAuditEntry['route'], providerId: string) => boolean;
let wireRoutePinChecker: WireRoutePinChecker | null = null;
export const registerWireRoutePins = (checker: WireRoutePinChecker): void => {
    wireRoutePinChecker = checker;
};
const isRoutePinned = (route: WireAuditEntry['route'], providerId: string): boolean =>
    wireRoutePinChecker?.(route, providerId) ?? false;

/** Map harness tiers onto xAI's 4-level scale. */
const XAI_EFFORT_MAP: Record<ReasoningEffort, 'low' | 'medium' | 'high' | 'xhigh' | null> = {
    // The lowest value there is; 'off' doesn't exist.
    off: 'low',
    low: 'low',
    medium: 'medium',
    high: 'high',
    max: 'xhigh',
    auto: null,
};

/** Map harness tiers onto OpenAI's 3-level scale (o1 / o3-mini). */
const OPENAI_EFFORT_MAP: Record<ReasoningEffort, 'low' | 'medium' | 'high' | null> = {
    off: 'low',
    low: 'low',
    medium: 'medium',
    high: 'high',
    max: 'high',
    auto: null,
};

/** GLM's literal string scale (docs use 'max' as a real value). */
const GLM_EFFORT_MAP: Record<ReasoningEffort, string | null> = {
    off: null,
    low: 'low',
    medium: 'medium',
    high: 'high',
    max: 'max',
    auto: null,
};

const DEEPSEEK_EFFORT_MAP: Record<ReasoningEffort, string | null> = {
    off: null,
    low: 'low',
    medium: 'medium',
    high: 'high',
    max: 'high',
    auto: null,
};

/**
 * Unknown gateways get only the three common values. 'max' becomes 'high'. 'off' and 'auto' send nothing, because a
 * gateway may refuse a field it doesn't know.
 */
const CUSTOM_EFFORT_MAP: Record<ReasoningEffort, 'low' | 'medium' | 'high' | null> = {
    off: null,
    low: 'low',
    medium: 'medium',
    high: 'high',
    max: 'high',
    auto: null,
};

const CUSTOM_EFFORT_ROUTE: WireAuditEntry['route'] = 'custom-effort';

/**
 * The fields for one effort on one route. Empty, with the reason, when the route doesn't fit. Callers use at most one
 * route.
 */
export const buildReasoningPatch = (
    config: Pick<ProviderConfig, 'id' | 'baseUrl' | 'apiFormat' | 'selectedModel' | 'modelOverrides'>,
    effort: ReasoningEffort,
): ReasoningBodyPatch => {
    const modelOverride = config.selectedModel ? config.modelOverrides?.[config.selectedModel] : undefined;
    if (modelOverride?.reasoningEnabled === false) {
        return {
            patch: {},
            audit: {
                route: 'none',
                effort,
                applied: false,
                reason: 'model override: reasoning disabled',
            },
        };
    }
    if (modelOverride?.reasoningEnabled === true && modelOverride.reasoningLevels && modelOverride.reasoningLevels.length > 0) {
        if (effort === 'off') {
            return {
                patch: {},
                audit: {
                    route: 'none',
                    effort,
                    applied: false,
                    reason: 'model override: effort=off omits reasoning parameter',
                },
            };
        }
        const levels = modelOverride.reasoningLevels;
        const lowerEffort = effort.toLowerCase();
        const exact = levels.find(l => l.level.trim().toLowerCase() === lowerEffort);
        const mapped = exact
            ?? (lowerEffort === 'max'
                ? levels[levels.length - 1]
                : lowerEffort === 'auto'
                    ? levels[Math.floor(levels.length / 2)]
                    : levels[0]);
        if (mapped && mapped.apiValue.trim()) {
            const apiVal = mapped.apiValue.trim();
            if (config.apiFormat === 'responses') {
                return {
                    patch: { reasoning: { effort: apiVal, summary: 'auto' } },
                    audit: {
                        route: 'responses-effort',
                        effort,
                        applied: true,
                        reason: `model override: reasoning.effort=${apiVal}`,
                    },
                };
            }
            const gateway = classifyReasoningGateway(config.baseUrl);
            const patch: Record<string, unknown> = gateway === 'openrouter'
                ? { reasoning: { effort: apiVal }, include_reasoning: true }
                : { reasoning_effort: apiVal };
            const field = gateway === 'openrouter' ? 'reasoning.effort' : 'reasoning_effort';
            return {
                patch,
                audit: {
                    route: CUSTOM_EFFORT_ROUTE,
                    effort,
                    applied: true,
                    reason: `model override: ${field}=${apiVal}`,
                },
            };
        }
    }
    const caps = detectWireCapabilities(config);
    if (caps.xaiEffort) {
        const value = XAI_EFFORT_MAP[effort];
        if (isRoutePinned('xai-effort', config.id)) {
            return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'xai route pinned off by a harness wire lesson (re-probe to clear)' } };
        }
        if (value) {
            return {
                patch: { reasoning_effort: value },
                audit: { route: 'xai-effort', effort, applied: true, reason: `reasoning_effort=${value}` },
            };
        }
        return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'xai route: effort=auto sends no knob' } };
    }
    if (caps.openaiEffort) {
        if (isRoutePinned('openai-effort', config.id)) {
            return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'openai route pinned off by a harness wire lesson (re-probe to clear)' } };
        }
        const value = OPENAI_EFFORT_MAP[effort];
        if (value) {
            return {
                patch: { reasoning_effort: value },
                audit: { route: 'openai-effort', effort, applied: true, reason: `reasoning_effort=${value}` },
            };
        }
        return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'openai route: effort=auto sends no knob' } };
    }
    if (caps.glmThinking) {
        if (isRoutePinned('glm-thinking', config.id)) {
            return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'glm route pinned off by a harness wire lesson (re-probe to clear)' } };
        }
        if (effort === 'auto') {
            return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'glm route: effort=auto sends no knob' } };
        }
        // 'low' also turns thinking off, for fast answers.
        const enabled = effort !== 'low' && effort !== 'off';
        const patch: Record<string, unknown> = { thinking: { type: enabled ? 'enabled' : 'disabled' } };
        const effortValue = GLM_EFFORT_MAP[effort];
        if (enabled && effortValue) patch.thinking_effort = effortValue;
        return {
            patch,
            audit: {
                route: 'glm-thinking',
                effort,
                applied: true,
                reason: enabled ? `thinking enabled (effort ${effortValue})` : 'thinking disabled (fast answer)',
            },
        };
    }
    if (caps.deepseekThinking) {
        if (isRoutePinned('deepseek-thinking', config.id)) {
            return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'deepseek route pinned off by a harness wire lesson (re-probe to clear)' } };
        }
        if (effort === 'auto') {
            return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'deepseek route: effort=auto sends no knob' } };
        }
        // 'off' and 'low' both switch thinking OFF (see the glm route).
        const enabled = effort !== 'low' && effort !== 'off';
        const patch: Record<string, unknown> = { thinking: { type: enabled ? 'enabled' : 'disabled' } };
        const effortValue = DEEPSEEK_EFFORT_MAP[effort];
        if (enabled && effortValue) patch.reasoning_effort = effortValue;
        return {
            patch,
            audit: {
                route: 'deepseek-thinking',
                effort,
                applied: true,
                reason: enabled ? `thinking enabled (effort ${effortValue})` : 'thinking disabled (fast answer)',
            },
        };
    }
    if (caps.anthropicThinking) {
        // claudeRequestPolicy.cjs decides what is sent; this only passes the wish.
        return {
            patch: {},
            audit: {
                route: 'anthropic-thinking',
                effort,
                applied: false,
                reason: `policy-owned: effort=${effort} honored by the Claude thinking policy`,
            },
        };
    }
    if (caps.responsesEffort) {
        if (isRoutePinned('responses-effort', config.id)) {
            return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'responses route pinned off by a harness wire lesson (re-probe to clear)' } };
        }
        // 'off' maps to the responses API's 'minimal' tier; 'max' has no
        // value above high, so it clamps to 'high'.
        const value = effort === 'off' ? 'minimal' : effort === 'max' ? 'high' : (effort as 'low' | 'medium' | 'high');
        if (effort !== 'auto') {
            return {
                patch: { reasoning: effort === 'off' ? { effort: value } : { effort: value, summary: 'auto' } },
                audit: { route: 'responses-effort', effort, applied: true, reason: effort === 'off' ? `reasoning.effort=${value}` : `reasoning.effort=${value}, summary=auto` },
            };
        }
        return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'responses route: effort=auto sends no knob' } };
    }
    if (caps.genericEffort) {
        if (isRoutePinned(CUSTOM_EFFORT_ROUTE, config.id)) {
            return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'custom-effort route pinned off by a harness wire lesson (re-probe to clear)' } };
        }
        const value = CUSTOM_EFFORT_MAP[effort];
        if (value) {
            const gateway = classifyReasoningGateway(config.baseUrl);
            const patch: Record<string, unknown> = gateway === 'openrouter'
                ? { reasoning: { effort: value } }
                : { reasoning_effort: value };
            // Effort alone asks the model to think; this asks the gateway to
            // return that thought. Keep it in the shared patch: the browser
            // proxy, direct SDK and desktop paths all build their wire here.
            patch.include_reasoning = true;
            const field = gateway === 'openrouter' ? 'reasoning.effort' : 'reasoning_effort';
            return {
                patch,
                audit: { route: CUSTOM_EFFORT_ROUTE, effort, applied: true, reason: `${field}=${value}, include_reasoning=true` },
            };
        }
        return { patch: {}, audit: { route: 'none', effort, applied: false, reason: `custom route: effort=${effort} sends no knob` } };
    }
    return { patch: {}, audit: { route: 'none', effort, applied: false, reason: 'no verified reasoning route for this wire shape (fail closed)' } };
};

declare module './GenericProviderService' {
    interface ChatRequestOptions {
        /** How hard to think in this call. 'auto' changes nothing. */
        reasoningEffort?: ReasoningEffort;
        /** Gets one entry per call: what was sent. */
        onWireAudit?: (entry: WireAuditEntry) => void;
    }
}

/** Adds the effort's fields to a chat-completions request. The entry comes back whether something was applied or not. */
export const applyReasoningToChatParams = (
    config: Pick<ProviderConfig, 'id' | 'baseUrl' | 'apiFormat' | 'selectedModel' | 'modelOverrides'>,
    params: Record<string, unknown>,
    options?: Pick<ChatRequestOptions, 'reasoningEffort' | 'onWireAudit'>,
): WireAuditEntry => {
    const effort = options?.reasoningEffort ?? 'auto';
    const { patch, audit } = buildReasoningPatch(config, effort);
    for (const [key, value] of Object.entries(patch)) params[key] = value;
    options?.onWireAudit?.(audit);
    return audit;
};
