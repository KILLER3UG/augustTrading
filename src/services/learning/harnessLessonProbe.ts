/**
 * harnessLessonProbe — the known-answer probes that write wire lessons into
 * `harnessLessons`. Split from the store because a probe sends a real request:
 * the provider transport imports the store (for its pin checker), so the store
 * must not import the transport back.
 */
import { buildReasoningPatch, type ReasoningEffort, type WireAuditEntry } from '../providers/reasoningControls';
import { sendChatRequest } from '../providers/GenericProviderService';
import type { ProviderConfig } from '../../types/provider';
import { clearHarnessLesson, listHarnessLessons, recordHarnessLesson } from './harnessLessons';

// ─── P6: known-answer probes (200-accepted ≠ honored) ────────────────────────

interface WireProbeResult {
    /** The provider+model probed. */
    providerId: string;
    model: string;
    /** The effort tier the probe requested. */
    requestedEffort: ReasoningEffort;
    /** What the wire audit said about the request body. */
    audit: WireAuditEntry;
    /** Whether the call succeeded AND the knob provably reached the provider
     *  (a 400 rejecting the knob is evidence the knob IS honored — it was
     *  read; a silent 200 with the knob stripped is NOT). */
    honored: boolean;
    /** How honor was determined. */
    evidence: string;
}

/**
 * Probe ONE provider with a known-answer request at a HIGH effort tier.
 *
 * The probe distinguishes three outcomes:
 *  1. success + audit applied → the knob reached the wire (honored, subject
 *     to the provider not silently stripping it — the audit says we SENT it).
 *  2. 400-class failure whose error mentions the knob field → the knob was
 *     READ by the provider (honored but rejected — e.g. grok-fast rejects
 *     reasoning_effort; that model should be excluded via the fail-closed
 *     detection, and this result proves the exclusion is needed).
 *  3. success + audit no-op/fail-closed → the harness never sent a knob —
 *     nothing was learned about the provider (honored=false, evidence says
 *     the harness sent no knob).
 */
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
                // 512, not 64: a thinking-default model spends
                // part of the budget reasoning; at 64 the visible reply can
                // legitimately come back empty and the probe would pin off
                // a WORKING provider.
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
            // INCONCLUSIVE, not broken: the knob reached the wire (the call
            // succeeded with it in the body) but the known-answer check
            // missed. probeAndLearn must NOT pin a route off on this.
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
        // Tightened heuristic: the provider must name the knob
        // field in a REJECTION context — a bare substring match on
        // 'thinking' caught unrelated error text.
        const rejection = /unrecognized|invalid|not\s+(a\s+)?(valid|supported|allowed)|unsupported|unknown|extra.*argument|argument.*not|rejected/i.test(message);
        if (rejection && message.toLowerCase().includes(knobField)) {
            // The provider read the field and rejected its VALUE — proof the
            // knob reaches the wire (the harness must exclude this shape).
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

/**
 * Run a probe and record what it proved as a harness lesson (probe → lesson write
 * path). A probe that finds a fail-closed no-op where the user EXPECTS a knob
 * records a 'wire' lesson; a probe that proves the knob reaches the wire
 * clears any stale pin recorded against it.
 */
export const probeAndLearn = async (
    config: ProviderConfig,
    effort: ReasoningEffort = 'high',
): Promise<WireProbeResult> => {
    const result = await probeWireSupport(config, effort);
    const routeLabel = result.audit.route;
    if (result.honored) {
        // The knob reached the wire — clear any pin recorded against this
        // provider+route (the re-probe is the clearing evidence).
        const stale = listHarnessLessons().filter(l =>
            l.kind === 'wire'
            && l.provider === config.id
            && l.pattern.toLowerCase().includes(`route=${routeLabel}`.toLowerCase())
        );
        for (const l of stale) clearHarnessLesson(l.id);
    } else if (result.audit.applied) {
        // Only HARD evidence pins: the call failed and the provider did not
        // name the knob (a broken route). "200 + no OK" is INCONCLUSIVE
        // — a thinking-default model can legitimately return
        // no visible text — and must never pin off a working provider.
        if (result.evidence.startsWith('inconclusive')) {
            // No lesson; the probe simply taught nothing.
        } else {
            recordHarnessLesson({
                kind: 'wire',
                scope: 'wireReasoningEffort',
                provider: config.id,
                pattern: `route=${routeLabel} broken on ${config.apiFormat}/${config.selectedModel}`,
                lesson: `The ${routeLabel} reasoning knob failed on this endpoint — effort tiers are pinned off for this provider until a re-probe succeeds.`,
                evidenceId: `probe:${result.providerId}:${Date.now()}`,
            });
        }
    } else if (result.audit.route === 'none') {
        // The harness sent no knob where one may have applied — worth a
        // lesson ONLY if the reason indicates an unverified shape (not a
        // deliberate 'auto').
        if (result.evidence.includes('fail-closed')) {
            recordHarnessLesson({
                kind: 'wire',
                scope: 'wireReasoningEffort',
                provider: config.id,
                pattern: `${routeLabel} unverified for ${config.apiFormat}/${config.selectedModel}`,
                lesson: `No verified reasoning route for this wire shape — effort knobs are not sent (fail closed). Probe again if the provider documents support.`,
                evidenceId: `probe:${result.providerId}:${Date.now()}`,
            });
        }
    }
    return result;
};
