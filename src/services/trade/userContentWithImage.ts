/**
 * userContentWithImage — the one place a turn's screenshot becomes message
 * content. Its own module so both turn paths (the dock's runner and the Agents
 * surface) import it without importing each other.
 */
import type { ContentPart } from '../providers/GenericProviderService';
import { isVisionModel } from '../../utils/modelUtils';

/** An image the composer attached to this turn, in the shape the runner needs. */
export type ScreenshotAttachment = { kind: string; payload: string };

/**
 * Attach a screenshot to a turn — or say plainly that this seat cannot see it.
 *
 * This lives in ONE place because the two callers used to disagree, and the
 * disagreement was invisible from the outside. The solo path built a real
 * `image_url` part. The panel path built a plain string and dropped the
 * attachment entirely, while offering the user the same camera button. So in a
 * multi-seat panel — the app's headline mode — the user clicked the camera,
 * saw the screenshot in their own bubble, and every seat answered blind. No
 * error, no notice, and every measurement you would naturally take (button
 * enabled, bubble renders, model replies) is identical across both states.
 *
 * The fallback is not decoration either: a seat that cannot see images must
 * be told, or it invents a confident read of a chart it never received. A
 * panel can mix vision and text-only seats, so this is decided PER SEAT.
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
