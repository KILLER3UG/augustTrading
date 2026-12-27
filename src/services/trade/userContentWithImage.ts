/** Adds a screenshot to a message. A file of its own, so that both kinds of chat can use it. */
import type { ContentPart } from '../providers/GenericProviderService';
import { isVisionModel } from '../../utils/modelUtils';

/** An image the composer attached to this turn, in the shape the runner needs. */
export type ScreenshotAttachment = { kind: string; payload: string };

/**
 * A model that can't see images is told so, or it would describe a chart it never got. Decided for each model, since a
 * group can have both kinds.
 */
export const userContentWithImage = (
    text: string,
    attachment: ScreenshotAttachment | undefined,
    selectedModel: string,
): string | ContentPart[] => {
    if (!attachment) return text;
    if (isVisionModel(selectedModel)) {
        return [
            { type: 'text', text },
            { type: 'image_url', image_url: { url: attachment.payload } },
        ];
    }
    return `${text}\n\n[The user attached a chart screenshot but this model cannot see images.]`;
};
