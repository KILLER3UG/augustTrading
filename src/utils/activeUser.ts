/** The open profile, for code outside of React. */
export const LAST_ACTIVE_USER_KEY = 'last_active_user';

export const getActiveUsername = (): string =>
    (typeof localStorage !== 'undefined' && localStorage.getItem(LAST_ACTIVE_USER_KEY)) || 'default';
