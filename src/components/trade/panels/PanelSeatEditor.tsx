/**
 * PanelSeatEditor — the dock's panel seat strip (models and roster agents),
 * extracted from TradeChatPanel unchanged. It owns only seat mutation: the
 * dock keeps the `panelPickerFor` state that mounts it and the session list it
 * reads, and this component writes seats through the same chatStore path.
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
export interface PanelSeatEditorProps {
    /** The panel session whose seats are being edited. */
    sessionId: string;
    sessions: LiveSession[];
    bots: AgentBot[];
    /** The active fallback provider — the default owner of a bare model id. */
    provider?: ProviderConfig | null;
    /** The dock owns the shared picker's import (one selector by contract), so
     *  it renders it here with this editor's own seat handlers. */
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
        // Dedupe on the seat key, not modelId alone: two relays offering one
        // model are distinct seats, and an agent seated on that same model must
        // not displace (or be displaced by) the plain model seat.
        const next: PanelSeatRef = { providerId: pid, modelId };
        if (current.some(m => panelSeatKey(m) === panelSeatKey(next))) return;
        setPanelModels(sessionId, [...current, next]);
    }, [sessionId, provider, sessions, setPanelModels]);

    /** Seat a roster agent on the panel: it answers as itself — persona, its own
     *  provider/model and its own notebook — beside plain model seats. It still
     *  carries the bot's model pair so the seat survives the agent being
     *  deleted from the roster later. */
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
                {/* Roster agents seat beside models: same panel, but the
                    answer carries the agent's persona, its own model and
                    its own notebook. Hidden when there is no roster. */}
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
