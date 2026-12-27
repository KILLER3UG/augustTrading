import { Message, GlobalMemory } from '../types';

/**
 * What the prompt says about the memory: only a short list, one line per entry. The model loads the rest with `recall`.
 * The results per pattern family are given in full.
 */
const INDEX_LINE_CAP = 5;      // newest N lines per list section
const INDEX_TOTAL_CAP = 900;   // chars — snapshot-cap discipline 

export const buildGlobalMemoryIndex = (globalMemory: GlobalMemory): string => {
    const lines: string[] = [];

    // familyPerformance: verbatim stats block — MUST stay injected.
    const fams = Object.entries(globalMemory.familyPerformance || {});
    if (fams.length > 0) {
        lines.push('FAMILY PERFORMANCE (win rates by setup family):');
        for (const [family, stat] of fams.slice(0, 8)) lines.push(`- ${family}: ${stat}`);
    }

    if (Array.isArray(globalMemory.globalCorrections) && globalMemory.globalCorrections.length > 0) {
        const total = globalMemory.globalCorrections.length;
        lines.push(`CORRECTIONS (newest ${Math.min(total, INDEX_LINE_CAP)} of ${total}):`);
        for (const c of globalMemory.globalCorrections.slice(0, INDEX_LINE_CAP)) lines.push(`- ${c}`);
    }

    const prefs = globalMemory.userPreferences;
    if (prefs && (prefs.leverageDefault > 0 || (prefs.favoriteAssets || []).length > 0 || prefs.preferredSetup)) {
        const favs = (prefs.favoriteAssets || []).slice(0, 5).join(', ');
        lines.push(`PREFERENCES: leverage default ${prefs.leverageDefault}x${favs ? ` · favorites: ${favs}` : ''}${prefs.preferredSetup ? ` · preferred setup: ${prefs.preferredSetup}` : ''}`);
    }

    // The notebook has a list of its own.

    if (lines.length === 0) return 'INDEX: empty (no journal history distilled yet).';
    const body = lines.join('\n');
    return body.length > INDEX_TOTAL_CAP ? `${body.slice(0, INDEX_TOTAL_CAP).trimEnd()}\n…` : body;
};

export const constructOptimizedContext = (
    _recentMessages: Message[],
    _threadSummary: string | undefined,
    globalMemory: GlobalMemory | undefined
): string => {
    let context = "";

    // The long-term memory, as a list
    if (globalMemory) {
        context += `\n\n**🧠 LAYER 3: GLOBAL MEMORY INDEX (LONG-TERM — detail via the recall tool):**\nMacro-context only; one line per entry. Need the full text of any line? Call recall with its topic.\n${buildGlobalMemoryIndex(globalMemory)}\n`;
    } else {
        context += `\n\n**🧠 LAYER 3: GLOBAL MEMORY:** No global memory initialized yet.\n`;
    }

    // The messages themselves are sent with the request.
    context += `\n\n**LAYER 1: IMMEDIATE CONTEXT (Recent Messages)**\nThe messages below are the most recent interactions.\n`;

    return context;
};

