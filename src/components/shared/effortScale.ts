/**
 * The six steps of thinking effort, for button, slider and shortcut. There is nothing between the steps. `auto` is a
 * real choice, the default of each task, and used when a stored value isn't known.
 */
import type { ReasoningEffort } from '../../services/providers/reasoningControls';

export type EffortChoice = ReasoningEffort | 'auto';

export const EFFORT_CHOICES: { id: EffortChoice; label: string }[] = [
    { id: 'off', label: 'Off' },
    { id: 'auto', label: 'Auto' },
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'max', label: 'Max' },
];

/** The trigger and the open menu show the same read for the same id — one
 *  lookup keeps them from drifting. */
export const effortChoiceOf = (id: EffortChoice): typeof EFFORT_CHOICES[number] =>
    EFFORT_CHOICES.find(c => c.id === id) ?? EFFORT_CHOICES[1];

/** The slider's number. Screen readers also get the name through `aria-valuetext`. */
export const effortIndexOf = (id: EffortChoice): number => {
    const i = EFFORT_CHOICES.findIndex(c => c.id === id);
    return i < 0 ? 1 : i;
};

export const effortAtIndex = (i: number): EffortChoice =>
    EFFORT_CHOICES[Math.min(Math.max(i, 0), EFFORT_CHOICES.length - 1)].id;

/** One step up, and from `max` back to `off`, so that the shortcut reaches every step. */
export const nextEffortTier = (id: EffortChoice): EffortChoice =>
    EFFORT_CHOICES[(effortIndexOf(id) + 1) % EFFORT_CHOICES.length].id;

/** The shortcut as text, with the signs that are on a Mac's keys. */
export const effortShortcutHint = (platform: string): string =>
    /Mac|iPhone|iPad/i.test(platform) ? '⌘⇧E' : 'Ctrl+Shift+E';
