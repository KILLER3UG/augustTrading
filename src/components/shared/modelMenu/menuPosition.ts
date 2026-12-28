import { FLYOUT_VIEWPORT_MARGIN } from '../flyoutLayout';

export const MENU_WIDTH = 320;
export const MENU_MAX_HEIGHT = 420;
export const PROVIDER_PANEL_WIDTH = 220;
const MIN_HEIGHT = 160;
const GAP = 4;

/** Where the button is on the screen, read when the menu opens. */
export interface ModelMenuAnchor {
    top: number;
    bottom: number;
    left: number;
    right: number;
}

export interface MenuPosition {
    top: number;
    left: number;
    maxHeight: number;
    openUp: boolean;
}

/** The place before the menu could be measured. */
export const firstMenuPosition = (anchor: ModelMenuAnchor): MenuPosition => ({
    top: Math.max(FLYOUT_VIEWPORT_MARGIN, anchor.top - GAP - MENU_MAX_HEIGHT),
    left: anchor.left,
    maxHeight: MENU_MAX_HEIGHT,
    openUp: true,
});

/** Above the button, because the composer is at the bottom of the screen. Below it when there is more room there. */
export const placeMenu = (anchor: Omit<ModelMenuAnchor, 'right'>, wantedHeight: number): MenuPosition => {
    const viewportH = window.innerHeight;
    const viewportW = window.innerWidth;
    const spaceAbove = anchor.top - GAP - FLYOUT_VIEWPORT_MARGIN;
    const spaceBelow = viewportH - anchor.bottom - GAP - FLYOUT_VIEWPORT_MARGIN;
    const height = Math.min(wantedHeight, MENU_MAX_HEIGHT);
    const maxHeight = Math.min(height, Math.max(MIN_HEIGHT, spaceAbove, spaceBelow));
    const openUp = spaceAbove >= height || spaceAbove >= spaceBelow;
    const top = openUp
        ? Math.max(FLYOUT_VIEWPORT_MARGIN, anchor.top - GAP - maxHeight)
        : Math.min(viewportH - FLYOUT_VIEWPORT_MARGIN - maxHeight, anchor.bottom + GAP);
    const left = anchor.left + MENU_WIDTH > viewportW - FLYOUT_VIEWPORT_MARGIN
        ? Math.max(FLYOUT_VIEWPORT_MARGIN, viewportW - MENU_WIDTH - FLYOUT_VIEWPORT_MARGIN)
        : anchor.left;
    return { top, left, maxHeight, openUp };
};

/** Right of the menu, or left of it when both don't fit. */
export const placeProviderPanel = (menu: MenuPosition): { top: number; left: number } => {
    const right = menu.left + MENU_WIDTH + GAP;
    const fits = right + PROVIDER_PANEL_WIDTH <= window.innerWidth - FLYOUT_VIEWPORT_MARGIN;
    return {
        top: menu.top,
        left: fits ? right : Math.max(FLYOUT_VIEWPORT_MARGIN, menu.left - PROVIDER_PANEL_WIDTH - GAP),
    };
};
