/**
 * Tests whether a provider accepts the thinking setting, with one small question, and saves what it learned in
 * `harnessLessons`. It is a file of its own because the provider code reads `harnessLessons`, and this file sends requests.
 */
import { buildReasoningPatch, type ReasoningEffort, type WireAuditEntry } from '../providers/reasoningControls';
import { sendChatRequest } from '../providers/GenericProviderService';
import type { ProviderConfig } from '../../types/provider';
import { clearHarnessLesson, listHarnessLessons, recordHarnessLesson } from './harnessLessons';

interface WireProbeResult {
    providerId: string;
    model: string;
    requestedEffort: ReasoningEffort;
    /** What was put in the request. */
    audit: WireAuditEntry;
    /** True when the provider read the setting. That includes a provider that rejects it. */
    honored: boolean;
    /** Why, in words. */
    evidence: string;
}

/** Asks for "OK" with the given effort. An error that names the setting proves that the provider read it. */
const probeWireSupport = async (
    config: ProviderConfig,
    effort: ReasoningEffort = 'high',
): Promise<WireProbeResult> => {
    const { audit } = buildReasoningPatch(config, effort);
    let honored = false;
    let evidence: string;
    try {
        const reply = await sendChatRequest(
            { ...config, apiKey: config.apiKey?.trim() || 'not-needed' },
            [{ role: 'user', content: 'Reply with exactly: OK' }],
            {
                // A model that thinks first needs room, or a working provider would answer with nothing.
                maxTokens: 512,
                temperature: 0,
                signal: AbortSignal.timeout(30_000),
                reasoningEffort: effort,
            },
        );
        if (audit.applied && /OK/i.test(reply || '')) {
            honored = true;
            evidence = `knob sent (${audit.reason}) and the model replied OK`;
        } else if (audit.applied) {
            // The request went through, so this says nothing against the provider.
            evidence = `inconclusive: knob sent (${audit.reason}) but the reply lacked OK — no lesson recorded`;
        } else {
            evidence = `no knob sent (fail-closed: ${audit.reason})`;
        }
    } catch (error) {
        const message = String((error as { message?: unknown } | null | undefined)?.message || error);
        const knobField = audit.route === 'xai-effort' || audit.route === 'openai-effort' ? 'reasoning_effort'
            : audit.route === 'glm-thinking' || audit.route === 'deepseek-thinking' ? 'thinking'
                : audit.route === 'responses-effort' ? 'reasoning'
                    : 'thinking';
        // "thinking" alone appears in other errors too, so the error must also say that something was rejected.
        const rejection = /unrecognized|invalid|not\s+(a\s+)?(valid|supported|allowed)|unsupported|unknown|extra.*argument|argument.*not|rejected/i.test(message);
        if (rejection && message.toLowerCase().includes(knobField)) {
            honored = true;
            evidence = `provider rejected the ${knobField} field (${message.slice(0, 160)})`;
        } else {
            evidence = `call failed before the knob could be judged (${message.slice(0, 160)})`;
        }
    }
    return {
        providerId: config.id,
        model: config.selectedModel,
        requestedEffort: effort,
        audit,
        honored,
        evidence,
    };
};

/** Tests a provider and saves the result. A pass removes the lessons against this setting, a clear failure adds one. */
export const probeAndLearn = async (config: ProviderConfig, effort: ReasoningEffort = 'high'): Promise<WireProbeResult> => {
    const result = await probeWireSupport(config, effort);
    const { audit, honored, evidence } = result;
    const model = `${config.apiFormat}/${config.selectedModel}`;
    const learn = (pattern: string, lesson: string): void => {
        recordHarnessLesson({
            kind: 'wire',
            scope: 'wireReasoningEffort',
            provider: config.id,
            pattern,
            lesson,
            evidenceId: `probe:${result.providerId}:${Date.now()}`,
        });
    };
    if (honored) {
        const route = `route=${audit.route}`.toLowerCase();
        listHarnessLessons()
            .filter(l => l.kind === 'wire' && l.provider === config.id && l.pattern.toLowerCase().includes(route))
            .forEach(l => clearHarnessLesson(l.id));
    } else if (audit.applied) {
        // Only a failed call counts. A model may answer without text and still work.
        if (!evidence.startsWith('inconclusive')) {
            learn(`route=${audit.route} broken on ${model}`,
                `The ${audit.route} reasoning knob failed on this endpoint — effort tiers are pinned off for this provider until a re-probe succeeds.`);
        }
    } else if (audit.route === 'none' && evidence.includes('fail-closed')) {
        learn(`${audit.route} unverified for ${model}`,
            `No verified reasoning route for this wire shape — effort knobs are not sent (fail closed). Probe again if the provider documents support.`);
    }
    return result;
};
