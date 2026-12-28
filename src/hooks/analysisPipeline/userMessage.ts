import { MessageRole, type ImageMetadata, type Message } from '../../types';

const unique = (texts: ReadonlyArray<string | undefined>): string[] => [...new Set(texts.filter((t): t is string => Boolean(t)))];

/** What the trader wrote, as a chat message. A question about an earlier message keeps that one's chart text. */
export const buildUserMessage = (text: string, images: ImageMetadata[], followSource?: Message): Message => {
    const chartTexts = unique([...images.map(img => img.fullAnalysisText), ...(followSource?.ocrCache?.texts ?? [])]);
    return {
        id: `user-${Date.now()}`,
        role: MessageRole.USER,
        text,
        createdAt: new Date().toISOString(),
        images: images.map(img => img.dataURL),
        imageSummaries: images.map(img => img.summary).filter((s): s is string => Boolean(s)),
        ocrModelUsed: unique(images.map(img => img.ocrModelUsed)).join(','),
        ocrCache: chartTexts.length > 0 ? { texts: chartTexts } : undefined,
    };
};
