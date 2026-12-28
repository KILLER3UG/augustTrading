/** Things that wait until a chat can take them: market events for the model, and a slash command for the panel. */

import type { HarnessSignal } from '../chatStoreTypes';
import { commit } from './changes';
import { state } from './state';

const MAX_WAITING = 8;

export const queueHarnessSignal = (text: string, sid?: string, fullAnalysis = false): void => {
    const signal = { text, ...(sid ? { sid } : {}), ...(fullAnalysis ? { fullAnalysis } : {}) };
    state.signals = [...state.signals, signal].slice(-MAX_WAITING);
    commit();
};

/** Hands out all of them, those of one chat, or those that belong to none ('unbound'). */
export const takeHarnessSignals = (only?: string): HarnessSignal[] => {
    const isWanted = ({ sid }: HarnessSignal): boolean => only === undefined || (only === 'unbound' ? !sid : sid === only);
    const taken = state.signals.filter(isWanted);
    if (taken.length === 0) return [];
    state.signals = state.signals.filter(signal => !isWanted(signal));
    commit();
    return taken;
};

let slashCommand: string | null = null;

/** Keeps a command until the chat panel is on screen. */
export const queuePendingSlashCommand = (command: string): void => { slashCommand = command.trim() || null; };

export const consumePendingSlashCommand = (): string | null => {
    const command = slashCommand;
    slashCommand = null;
    return command;
};

/** Of a deleted chat, or everything when the user changes. */
export const clearSignals = (sid?: string): void => {
    state.signals = sid === undefined ? [] : state.signals.filter(signal => signal.sid !== sid);
    if (sid === undefined) slashCommand = null;
};
