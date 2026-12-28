/**
 * Not every provider knows every field. When one refuses a request (400 or 422), simpler ones follow: with plain JSON
 * instead of a shape, without either, and without the extras.
 */

import type { ProviderConfig } from '../../../types/provider';
import { detectWireCapabilities } from '../reasoningControls';
import { isRefusedRequest } from './errors';
import type { ChatRequestOptions } from './types';

type Params = Record<string, unknown>;

/** The shape, when this provider supports it. */
export const supportedJsonSchema = (config: ProviderConfig, options?: ChatRequestOptions): ChatRequestOptions['jsonSchema'] =>
    options?.jsonSchema?.schema && detectWireCapabilities(config).jsonSchema ? options.jsonSchema : undefined;

export const jsonResponseFormat = (config: ProviderConfig, options?: ChatRequestOptions): Params | undefined => {
    const jsonSchema = supportedJsonSchema(config, options);
    if (jsonSchema) {
        return {
            type: 'json_schema',
            json_schema: {
                name: jsonSchema.name || 'august_json',
                // Strict would make every field required. The caller checks the result anyway.
                strict: false,
                schema: jsonSchema.schema,
            },
        };
    }
    return options?.jsonMode ? { type: 'json_object' } : undefined;
};

const without = (params: Params, ...keys: string[]): Params => {
    const copy = { ...params };
    for (const key of keys) delete copy[key];
    return copy;
};

const withSimplerFormat = (params: Params, jsonMode?: boolean): Params => {
    const format = params.response_format as { type?: string } | undefined;
    return format?.type === 'json_schema' && jsonMode
        ? { ...params, response_format: { type: 'json_object' } }
        : without(params, 'response_format');
};

const wantsJson = (options?: ChatRequestOptions): boolean => Boolean(options?.jsonMode || options?.jsonSchema);

/** Some models refuse a temperature while they think. */
const mayRefuseTemperature = (params: Params): boolean =>
    params.temperature !== undefined && Boolean(params.reasoning || params.thinking || params.reasoning_effort);

/** The request, then simpler ones. Each has one thing less than the one before; the last has no tools. */
export const requestSteps = (params: Params, options?: ChatRequestOptions): Params[] => {
    const steps: Params[] = [{ ...params }];
    const last = (): Params => steps[steps.length - 1];
    if (wantsJson(options) && last().response_format !== undefined) {
        steps.push(withSimplerFormat(last(), options?.jsonMode));
        if (last().response_format !== undefined) steps.push(without(last(), 'response_format'));
    }
    if (last().include_reasoning !== undefined) steps.push(without(last(), 'include_reasoning'));
    if (mayRefuseTemperature(last())) steps.push(without(last(), 'temperature'));
    if (last().tools !== undefined) steps.push(without(last(), 'tools', 'tool_choice'));
    return steps;
};

/** The same for a stream, but each step leaves out something else from the first request, and never the tools. */
export const streamSteps = (params: Params, options?: ChatRequestOptions): Params[] => {
    const steps: Params[] = [params];
    if (wantsJson(options) && params.response_format) {
        const simpler = withSimplerFormat(params, options?.jsonMode);
        steps.push(simpler);
        if (simpler.response_format !== undefined) steps.push(without(simpler, 'response_format'));
    }
    if (params.stream_options) steps.push(without(params, 'stream_options'));
    if (params.include_reasoning !== undefined) steps.push(without(params, 'include_reasoning'));
    if (mayRefuseTemperature(params)) steps.push(without(params, 'temperature'));
    return steps;
};

/** The first answer that isn't refused. Any other error ends it at once, because `withRetry` handles those. */
export const firstAccepted = async <T>(steps: Params[], send: (params: Params) => Promise<T>): Promise<T> => {
    let refusal: unknown;
    for (const params of steps) {
        try {
            return await send(params);
        } catch (error) {
            if (!isRefusedRequest(error)) throw error;
            refusal = error;
        }
    }
    throw refusal ?? new Error('Provider request failed');
};
