/**
 * Desk tools — live lookups analysts can call before writing the trade brief.
 * Uses existing market services + a keyless web search (DuckDuckGo).
 * Confirmed ToolForge tools (model-authored HTTP recipes, services/tools/
 * toolForge) merge into the same loop via their own hardened executor.
 */

import type { SkillWriteReview } from '../../../learning/SkillFileService';
// The moved vocabulary is re-exported for the lazy consumers and the
// contract suite: one definition, two addresses.
// The market-structure tools ride in LAZY, like the hybrid packet: the cores
// and their adapter stay out of the entry graph until a seat actually calls
// one (O-146 — the entry chunk is over its ratchet; a static import here
// grows it for every boot). Types are erased, so they may import statically.

/** The one lazy door to the market-structure tool adapters. */
const importMarketTools = (): Promise<typeof import('../.././marketTools')> => import('../.././marketTools');

export const skillReviewFromTranscript = (
    messages: Array<{ content?: unknown }>,
): SkillWriteReview => {
    let indexVersion: string | undefined;
    const opened = new Map<string, string>();
    for (const m of messages) {
        const text = typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content)
                ? m.content
                    .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string')
                        ? (part as { text: string }).text
                        : '')
                    .join('\n')
                : '';
        if (!text) continue;
        const index = /"skills":\[[\s\S]*?"version":"([0-9a-f]{8})"/.exec(text);
        if (index) indexVersion = index[1];
        for (const read of text.matchAll(/^# (\S+)\nName: [^\n]*\nDescription: [^\n]*\nVersion: ([0-9a-f]{8})\b/gm)) {
            opened.set(read[1], read[2]);
        }
    }
    return { indexVersion, opened };
};

