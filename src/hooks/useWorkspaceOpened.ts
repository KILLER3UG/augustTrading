import { useEffect, useRef } from 'react';
import { workspaceOpened } from '../services/trade/workspaceOpening';

/** Let held messages go once loading the workspace has ended, also when it
 *  failed. */
export function useWorkspaceOpened(isLoading: boolean): void {
    const started = useRef(false);
    useEffect(() => {
        if (isLoading) started.current = true;
        if (isLoading || !started.current) return;
        // After this commit: the dock first follows the loaded conversation.
        const timer = window.setTimeout(workspaceOpened, 0);
        return () => window.clearTimeout(timer);
    }, [isLoading]);
}
