/** Reads scanned PDF pages with the vision model from Settings. The trader can edit the prompt in Settings. */

import { ProviderConfig } from '../../types/provider';
import { ChatMessage, sendChatRequest } from '../providers/GenericProviderService';
import { getPrompt } from '../infrastructure/PromptOverrideService';
import { TASK_BUDGETS } from '../providers/taskBudgets';
import { PdfPageToOcr } from '../infrastructure/pdfTextExtractor';

// Also the default in `constants/promptRegistry.ts`.
export const DEFAULT_OCR_PAGE_PROMPT = `You are a precise OCR engine. Transcribe ALL text visible in this page image of a trading book, exactly as written — headings, body text, tables, captions, numbers, and footnotes.

Rules:
- Preserve line breaks between paragraphs.
- Do not add commentary, explanations, or markdown formatting.
- Output ONLY the transcribed text.`;

const ocrPdfPage = async (
    page: PdfPageToOcr,
    config: ProviderConfig,
    signal?: AbortSignal
): Promise<string> => {
    const messages: ChatMessage[] = [{
        role: 'user',
        content: [
            { type: 'text', text: getPrompt('strategy.ocr_page', DEFAULT_OCR_PAGE_PROMPT) },
            { type: 'image_url', image_url: { url: page.dataUrl } },
        ],
    }];
    const text = await sendChatRequest(config, messages, { maxTokens: TASK_BUDGETS.ocr, signal });
    return (text || '').trim();
};

/** One page at a time, because these requests are large and the provider limits them. */
export const ocrPdfPages = async (
    pages: PdfPageToOcr[],
    config: ProviderConfig,
    signal?: AbortSignal,
    onProgress?: (done: number, total: number) => void
): Promise<string> => {
    const parts: string[] = [];
    for (let i = 0; i < pages.length; i++) {
        const text = await ocrPdfPage(pages[i], config, signal);
        if (text) parts.push(`\n=== PAGE ${pages[i].pageNumber} (OCR) ===\n${text}`);
        onProgress?.(i + 1, pages.length);
    }
    return parts.join('');
};
