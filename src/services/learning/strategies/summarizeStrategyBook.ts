/** Turns the text of an uploaded trading book into a short list of strategies. */
import type { ProviderConfig } from '../../../types/provider';
import { getPrompt } from '../../infrastructure/PromptOverrideService';
import { getQuickResponse } from '../../providers/GenericProviderService';
import { DEFAULT_SUMMARIZE_PROMPT } from './bookSummaryPrompt';

const CHUNK_CHARS = 60_000;
const CHUNK_OVERLAP = 3_000;
/** Enough for 400,000 characters, the most that is read from a PDF. */
const MAX_CHUNKS = 7;

const splitChunks = (text: string): string[] => {
    const chunks: string[] = [];
    let start = 0;
    while (start < text.length && chunks.length < MAX_CHUNKS) {
        chunks.push(text.slice(start, start + CHUNK_CHARS));
        start += CHUNK_CHARS - CHUNK_OVERLAP;
    }
    return chunks;
};

/** Summarizes the book in parts, then merges the parts. Throws when the model cannot be reached. */
export const summarizeStrategiesPdf = async (
    text: string,
    sourceName: string,
    config: ProviderConfig,
    signal?: AbortSignal
): Promise<string> => {
    const summarizePrompt = getPrompt('strategy.summarize_pdf', DEFAULT_SUMMARIZE_PROMPT);
    const chunks = splitChunks(text.trim());

    if (chunks.length === 0) return '';

    const sectionResults: string[] = [];
    for (const [i, chunk] of chunks.entries()) {
        const chunkPrompt = `Section ${i + 1}/${chunks.length} of "${sourceName}".

${chunk}`;
        const result = await getQuickResponse(config, chunkPrompt, summarizePrompt, {
            maxTokens: 4096,
            signal,
        });
        const trimmed = result?.trim() || '';
        if (trimmed && !/no actionable strategies found/i.test(trimmed)) {
            sectionResults.push(trimmed);
        }
    }

    if (sectionResults.length === 0) return 'No actionable strategies found.';

    if (sectionResults.length > 1) {
        const mergePrompt = `Below are strategy lists extracted from different sections of "${sourceName}". Merge them into ONE final list:
- Deduplicate overlapping strategies (keep the most complete version).
- Drop anything non-actionable.
- Keep concrete numbers exactly.
- Order by importance (most generally applicable first).

${sectionResults.join('\n\n---SECTION---\n\n')}

Final consolidated strategy list:`;
        const merged = await getQuickResponse(config, mergePrompt, summarizePrompt, {
            maxTokens: 4096,
            signal,
        });
        if (merged?.trim()) return merged.trim();
    }

    return sectionResults.join('\n\n---\n\n');
};
