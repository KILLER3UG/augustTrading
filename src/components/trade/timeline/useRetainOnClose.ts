import { useEffect, useRef, useState } from 'react';

/** A little longer than the 200 ms closing animation. */
const CLOSE_RETAIN_MS = 210;

/** What a drawer shows. It keeps the last content while it closes, so that it does not turn empty before the
 *  animation ends. */
export const useRetainOnClose = <T>(open: boolean, value: T): T => {
    const last = useRef(value);
    if (open) last.current = value;
    const [retained, setRetained] = useState(open);
    useEffect(() => {
        if (open) {
            setRetained(true);
            return;
        }
        const timer = setTimeout(() => setRetained(false), CLOSE_RETAIN_MS);
        return () => clearTimeout(timer);
    }, [open]);
    return !open && retained ? last.current : value;
};
