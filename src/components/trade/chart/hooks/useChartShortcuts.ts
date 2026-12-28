import { useEffect } from 'react';
import { isEditableKeyboardTarget } from '../../../../services/trade/chartDeckCore';
import type { DrawTool } from '../../../../services/trade/chartDrawings';
import { useLatestRefs } from './useChartRefs';

/** With Alt. */
const TOOL_KEYS: Record<string, DrawTool> = { t: 'trend', h: 'hline', j: 'hray', v: 'vline', f: 'fib', a: 'text' };

interface ShortcutActions {
    cancel: () => void;
    /** Return false when there was nothing to do. Then the key keeps its normal meaning. */
    removeSelected: () => boolean;
    undo: () => boolean;
    redo: () => boolean;
    toggleFocus: () => boolean;
    toggleRail: () => void;
    toggleDrawings: () => void;
    pickTool: (tool: DrawTool) => void;
    resetView: () => void;
}

/** Runs the shortcut of this key. True when there was one. */
const runShortcut = (ev: KeyboardEvent, actions: ShortcutActions): boolean => {
    const key = ev.key.toLowerCase();
    const mod = ev.ctrlKey || ev.metaKey;
    if (ev.key === 'Delete' || ev.key === 'Backspace') return actions.removeSelected();
    if (mod && ev.altKey && key === 'd') { actions.toggleRail(); return true; }
    if (mod && ev.altKey && key === 'h') { actions.toggleDrawings(); return true; }
    if (mod && !ev.altKey && !ev.shiftKey && (ev.key === '\\' || ev.code === 'Backslash')) return actions.toggleFocus();
    if (ev.altKey && !mod) {
        if (ev.shiftKey) {
            if (key !== 'r') return false;
            actions.pickTool('rect');
            return true;
        }
        if (key === 'r') { actions.resetView(); return true; }
        const tool = TOOL_KEYS[key];
        if (tool) actions.pickTool(tool);
        return Boolean(tool);
    }
    if (mod && key === 'z') return ev.shiftKey ? actions.redo() : actions.undo();
    if (mod && key === 'y') return actions.redo();
    return false;
};

/** The chart's shortcuts. They do nothing while the trader types. */
export const useChartShortcuts = (actions: ShortcutActions): void => {
    const latest = useLatestRefs({ actions });
    useEffect(() => {
        const onKeyDown = (ev: KeyboardEvent): void => {
            const target = ev.target as HTMLElement | null;
            if (isEditableKeyboardTarget(target?.tagName, target?.isContentEditable)) return;
            // Other parts of the page may use Escape too, so its normal meaning stays.
            if (ev.key === 'Escape') latest.actions.current.cancel();
            else if (runShortcut(ev, latest.actions.current)) ev.preventDefault();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [latest]);
};
