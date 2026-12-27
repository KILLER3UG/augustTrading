/**
 * Picks which models and agents answer together in a panel chat.
 */

import React, { useCallback } from 'react';
import type { ProviderConfig } from '../../../types/provider';
import * as chatStore from '../../../services/trade/chatStore';
import type { LiveSession } from '../../../services/trade/chatStore';
import { PANEL_MAX_MODELS, type PanelSeatRef } from '../../../services/trade/chatSessions';
import { panelSeatKey } from '../../../services/trade/chatPanel';
import type { AgentBot } from '../../../services/agents/agentRoster';
import { formatModelDisplayName } from '../../../utils/providerUtils';
import { X } from '../../shared/Icons';

import { TONE } from '../../../utils/runStatus';
interface PanelSeatEditorProps {
    sessionId: string;
    sessions: LiveSession[];
    bots: AgentBot[];
    /** For a model saved without its provider. */
    provider?: ProviderConfig | null;
    renderSeatPicker: (props: { onChange: (value: string) => void; disabledValues: Set<string> }) => React.ReactNode;
    onClose: () => void;
}

const PanelSeatEditor: React.FC<PanelSeatEditorProps> = ({
    sessionId, sessions, bots, provider, renderSeatPicker, onClose,
}) => {
    const panelModels = sessions.find(s => s.id === sessionId)?.panelModels ?? [];

    const setPanelModels = useCallback((sid: string, models: PanelSeatRef[]): void => {
        chatStore.mutate(sid, s => ({ ...s, panelModels: models.slice(0, PANEL_MAX_MODELS) }));
    }, []);

    const addPanelSeat = useCallback((value: string): void => {
        if (!sessionId) return;
        const [providerId, modelId] = value.includes('::') ? value.split('::') : [provider?.id ?? '', value];
        if (!modelId) return;
        const session = sessions.find(s => s.id === sessionId);
        const current = session?.panelModels ?? [];
        const pid = providerId || provider?.id || '';
        // The same model from two providers is two seats, and so is an agent that uses that model.
        const next: PanelSeatRef = { providerId: pid, modelId };
        if (current.some(m => panelSeatKey(m) === panelSeatKey(next))) return;
        setPanelModels(sessionId, [...current, next]);
    }, [sessionId, provider, sessions, setPanelModels]);

    /** The agent answers with its own instructions, model and notebook. Its model is saved too, so the seat still works if the
     *  agent is deleted. */
    const addPanelAgentSeat = useCallback((botId: string): void => {
        if (!sessionId) return;
        const bot = bots.find(b => b.id === botId);
        if (!bot) return;
        const session = sessions.find(s => s.id === sessionId);
        const current = session?.panelModels ?? [];
        const next: PanelSeatRef = { providerId: bot.providerId, modelId: bot.modelId, botId: bot.id };
        if (current.some(m => panelSeatKey(m) === panelSeatKey(next))) return;
        setPanelModels(sessionId, [...current, next]);
    }, [bots, sessionId, sessions, setPanelModels]);

    return (
        <div className="shrink-0 space-y-1.5 border-b border-hairline bg-surface-panel/70 px-3 py-2" data-testid="panel-picker">
            <p className="text-ui-xs text-zinc-500">Panel seats ({panelModels.length}/{PANEL_MAX_MODELS}) — pick up to {PANEL_MAX_MODELS} models or agents; they answer together and talk to each other</p>
            <div className="flex flex-wrap items-center gap-1.5">
                {panelModels.map((m: PanelSeatRef) => (
                    <span key={panelSeatKey(m)} className="flex items-center gap-1 rounded-full border border-hairline bg-zinc-800 px-2 py-0.5 text-ui-xs text-zinc-200">
                        {m.botId ? (bots.find(b => b.id === m.botId)?.name ?? formatModelDisplayName(m.modelId)) : formatModelDisplayName(m.modelId)}
                        {m.botId && <span className="text-ui-2xs text-zinc-500">agent</span>}
                        <button type="button" aria-label={`Remove ${panelSeatKey(m)}`}
                            onClick={() => setPanelModels(sessionId, panelModels.filter((x: PanelSeatRef) => panelSeatKey(x) !== panelSeatKey(m)))}
                            className={`text-zinc-500 ${TONE.negative.hoverText}`}><X className="h-3 w-3" aria-hidden="true" /></button>
                    </span>
                ))}
                {panelModels.length < PANEL_MAX_MODELS && renderSeatPicker({
                    onChange: addPanelSeat,
                    disabledValues: new Set(panelModels.map((m: PanelSeatRef) => `${m.providerId}::${m.modelId}`)),
                })}
                {bots.length > 0 && panelModels.length < PANEL_MAX_MODELS && (
                    <span className="flex flex-wrap items-center gap-1" data-testid="panel-agent-picks">
                        <span className="text-ui-2xs text-zinc-600">agents</span>
                        {bots
                            .filter(b => !panelModels.some((m: PanelSeatRef) => m.botId === b.id))
                            .map(b => (
                                <button key={b.id} type="button" data-testid={`panel-agent-${b.id}`}
                                    onClick={() => addPanelAgentSeat(b.id)}
                                    className="rounded-full border border-hairline bg-zinc-800 px-2 py-0.5 text-ui-xs text-zinc-300 hover:bg-zinc-700">
                                    + {b.name}
                                </button>
                            ))}
                    </span>
                )}
                <button type="button" onClick={onClose}
                    className="rounded-full bg-zinc-700 px-2.5 py-1 text-ui-xs font-semibold text-zinc-100 hover:bg-zinc-600">
                    Done
                </button>
            </div>
        </div>
    );
};

export default PanelSeatEditor;
