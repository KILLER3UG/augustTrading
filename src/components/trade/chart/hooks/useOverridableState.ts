import { useCallback, useState } from 'react';

/** A value that the parent may control. Without a parent the chart keeps it itself. */
export const useOverridableState = <T>(
    controlled: T | undefined,
    onChange: ((next: T) => void) | undefined,
    initial: T,
): [T, (next: T) => void] => {
    const [own, setOwn] = useState(initial);
    const set = useCallback((next: T): void => {
        setOwn(() => next);
        onChange?.(next);
    }, [onChange]);
    return [controlled ?? own, set];
};
