/** The providers that August knows, with a few of their models. The full list is fetched from the provider. */

import type { ApiFormat, ModelCatalogEntry, ModelReasoningLevel } from '../../../types/provider';

export interface ProviderPresetDef {
    id: string;
    name: string;
    baseUrl: string;
    apiFormat: ApiFormat;
    requiresKey: boolean;
    defaultModels: readonly ModelCatalogEntry[];
    description: string;
}

export const DEFAULT_REASONING_LEVELS: readonly ModelReasoningLevel[] = [
    { level: 'low', apiValue: 'low' },
    { level: 'medium', apiValue: 'medium' },
    { level: 'high', apiValue: 'high' },
];

const model = (
    id: string, displayName: string, contextWindow: number, maxOutputTokens: number, can: { see?: boolean; reason?: boolean } = {},
): ModelCatalogEntry => ({
    id,
    displayName,
    contextWindow,
    maxOutputTokens,
    inputTypes: { text: true, image: can.see === true },
    reasoningEnabled: can.reason === true,
    ...(can.reason ? { reasoningLevels: [...DEFAULT_REASONING_LEVELS] } : {}),
    supportsTools: true,
});

export const PROVIDER_PRESETS: readonly ProviderPresetDef[] = [
    {
        id: 'openrouter',
        name: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiFormat: 'chat_completions',
        requiresKey: true,
        description: 'Unified multi-model gateway (OpenAI-compatible)',
        defaultModels: [
            model('deepseek/deepseek-r1', 'DeepSeek R1', 163_840, 16_384, { reason: true }),
            model('anthropic/claude-sonnet-4', 'Claude Sonnet 4', 200_000, 16_384, { see: true, reason: true }),
        ],
    },
    {
        id: 'deepseek',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiFormat: 'chat_completions',
        requiresKey: true,
        description: 'DeepSeek Chat & Reasoner API',
        defaultModels: [
            model('deepseek-chat', 'DeepSeek Chat', 128_000, 8_192),
            model('deepseek-reasoner', 'DeepSeek Reasoner', 128_000, 64_000, { reason: true }),
        ],
    },
    {
        id: 'anthropic',
        name: 'Anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiFormat: 'messages',
        requiresKey: true,
        description: 'Claude Messages API with extended thinking',
        defaultModels: [
            model('claude-sonnet-4-20250514', 'Claude Sonnet 4', 200_000, 16_384, { see: true, reason: true }),
            model('claude-opus-4-20250514', 'Claude Opus 4', 200_000, 16_384, { see: true, reason: true }),
        ],
    },
    {
        id: 'openai',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        apiFormat: 'chat_completions',
        requiresKey: true,
        description: 'OpenAI Chat Completions & Responses API',
        defaultModels: [
            model('gpt-4.1', 'GPT-4.1', 1_047_576, 32_768, { see: true }),
            model('o4-mini', 'o4-mini', 200_000, 100_000, { see: true, reason: true }),
        ],
    },
    {
        id: 'gemini',
        name: 'Google Gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiFormat: 'google',
        requiresKey: true,
        description: 'Google AI Studio Gemini generateContent API',
        defaultModels: [
            model('gemini-2.5-pro', 'Gemini 2.5 Pro', 1_048_576, 65_536, { see: true, reason: true }),
            model('gemini-2.5-flash', 'Gemini 2.5 Flash', 1_048_576, 65_536, { see: true, reason: true }),
        ],
    },
    {
        id: 'groq',
        name: 'Groq',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiFormat: 'chat_completions',
        requiresKey: true,
        description: 'Ultra-low latency OpenAI-compatible inference',
        defaultModels: [model('llama-3.3-70b-versatile', 'Llama 3.3 70B', 131_072, 32_768)],
    },
    {
        id: 'ollama',
        name: 'Ollama (Local)',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiFormat: 'chat_completions',
        requiresKey: false,
        description: 'Local Ollama server — no API key required',
        defaultModels: [],
    },
    {
        id: 'lmstudio',
        name: 'LM Studio (Local)',
        baseUrl: 'http://127.0.0.1:1234/v1',
        apiFormat: 'chat_completions',
        requiresKey: false,
        description: 'LM Studio local server (Developer → Start Server) — no API key required',
        defaultModels: [],
    },
    {
        id: 'nvidia',
        name: 'NVIDIA NIM',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        apiFormat: 'chat_completions',
        requiresKey: true,
        description: 'NVIDIA NIM OpenAI-compatible catalog',
        defaultModels: [],
    },
];

/** By id or name, whatever the case. */
export const findProviderPreset = (idOrName: string | undefined): ProviderPresetDef | undefined => {
    const wanted = idOrName?.trim().toLowerCase();
    return wanted ? PROVIDER_PRESETS.find(p => p.id === wanted || p.name.toLowerCase() === wanted) : undefined;
};
