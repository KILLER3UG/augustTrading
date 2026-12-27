/**
 * Whether a list opens above or below its button. The composer is at the bottom of the window, where a list has no room
 * below.
 */

/** Above, when it doesn't fit below and there is more room above. `panelHeight` is the largest height it can have. */
export const shouldOpenUpward = (
    rect: { top: number; bottom: number },
    panelHeight: number,
): boolean => {
    const below = window.innerHeight - rect.bottom;
    return below < panelHeight && rect.top > below;
};
