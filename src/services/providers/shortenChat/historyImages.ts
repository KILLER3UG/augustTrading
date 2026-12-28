import type { ChatMessage, ContentPart } from '../GenericProviderService';

/** How many images a chat may hold. Each one is large, and only the newest charts matter. */
export const DEFAULT_MAX_HISTORY_IMAGES = 2;

/** Stands where an older image was. */
export const IMAGE_PRUNE_STUB = '[Prior chart snapshot omitted to preserve context budget — call get_chart_view if needed]';

/** Keeps the newest images. The messages are copies, in the same order, with everything else as it was. */
export const pruneHistoryImages = (
    messages: readonly ChatMessage[], maxImages = DEFAULT_MAX_HISTORY_IMAGES,
): { messages: ChatMessage[]; prunedCount: number; prunedMessageIndices: number[] } => {
    const isImage = (part: ContentPart): boolean => part?.type === 'image_url';
    const partsOf = ({ content }: ChatMessage): ContentPart[] => (Array.isArray(content) ? content : []);
    const imageCount = messages.reduce((sum, m) => sum + partsOf(m).filter(isImage).length, 0);
    const prunedCount = Math.max(0, imageCount - Math.max(0, Math.floor(maxImages)));

    let left = prunedCount;
    const prunedMessageIndices: number[] = [];
    const pruned = messages.map((message, i): ChatMessage => {
        if (left === 0 || !partsOf(message).some(isImage)) return { ...message };
        prunedMessageIndices.push(i);
        const content = partsOf(message).map((part): ContentPart => {
            if (!isImage(part) || left === 0) return part;
            left -= 1;
            return { type: 'text', text: IMAGE_PRUNE_STUB };
        });
        return { ...message, content };
    });
    return { messages: pruned, prunedCount, prunedMessageIndices };
};
