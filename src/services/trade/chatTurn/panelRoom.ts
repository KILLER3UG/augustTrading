/** The panel: several models answer one question in turn, reading each other. */

import type { ChatMessage } from '../../providers/GenericProviderService';
import { userContentWithImage } from '../userContentWithImage';
import { settleDockEntry } from '../../../utils/rowSettlement';
import { composeUserTurnMessage } from '../tradeChatContext';
import { isPassReply } from '../../agents/groupRounds';
import { PANEL_MAX_MODELS } from '../chatSessions';
import * as chatStore from '../chatStore';
import type { LiveEntry } from '../chatStore';
import { panelSeats, planPanelTurn, formatRoomTranscript, parsePanelMentions } from '../chatPanel';
import { createPanelMailbox, formatDmEventLine } from '../../analysis/PanelMailbox';
import type { Attachment } from '../../../hooks/useChatAttachments';
import type { ChatTurnRunnerDeps } from './runnerDeps';
import { newId, workedMsFor } from './entryClock';
import { runSeatTurn } from './seatTurn';

interface PanelRoomInput {
    sid: string;
    seats: ReturnType<typeof panelSeats>;
    controller: AbortController;
    contextBlock: string;
    fileBlocks: string;
    text: string;
    imageAttachment?: Attachment;
    requireTools: boolean;
}

/** Give every seat its turn, then the synthesis. The caller owns the run slot and settles it. */
export const runPanelRoom = async (deps: ChatTurnRunnerDeps, input: PanelRoomInput): Promise<void> => {
    const { bots, configForSeat, systemPromptFor } = deps;
    const { sid, seats, controller, contextBlock, fileBlocks, text, imageAttachment, requireTools } = input;
    const mailbox = createPanelMailbox(seats.map(s => s.name));
    const spoken: string[] = [];
    const unavailableNotified = new Set<string>();
    // Seats an earlier speaker @mentioned: they go next.
    const pull: string[] = [];
    const room: { seatId: string; text: string; synthesis?: boolean }[] = [];
    const nameFor = (seatId: string): string => seats.find(s => s.id === seatId)?.name ?? seatId;
    for (let guard = 0; guard < PANEL_MAX_MODELS + 2; guard += 1) {
        const plan = planPanelTurn(seats, spoken, pull);
        if (!plan.seat) break;
        const seat = plan.seat;
        const seatBot = seat.botId ? bots.find(b => b.id === seat.botId) : undefined;
        // The seat's own model first, then the agent's current one if that pair is gone from Settings.
        const seatConfig = configForSeat(seat.providerId, seat.modelId)
            ?? (seatBot ? configForSeat(seatBot.providerId, seatBot.modelId) : null);
        if (!seatConfig) {
            // Say it once per seat: a silent skip looks like a hang, and the synthesis pass would repeat it.
            spoken.push(seat.id);
            if (!unavailableNotified.has(seat.id)) {
                unavailableNotified.add(seat.id);
                chatStore.mutate(sid, s => ({ ...s, entries: [...s.entries, {
                    id: newId('n'), role: 'ai' as const, text: '', streaming: false, notice: true,
                    speaker: seat.name,
                    tools: [`Seat unavailable — "${seat.name}" is no longer configured (Settings → Providers). Remove it or re-add its model.`],
                }] }));
            }
            continue;
        }
        const roomTranscript = formatRoomTranscript(room, nameFor);
        const turnIntro = plan.isSynthesis
            ? 'You are the LAST seat. Write ONE final answer for the user that synthesizes the whole panel above: agree where they agree, name where they disagree, and give the single actionable read of this chart. Keep every memory/skill/tool proposal you make explicitly labeled.'
            : roomTranscript
                ? 'Answer the user for this chart. Other seats already spoke (shown above) — build on or rebut their read, do not repeat it. You can @Name another seat to pull it into the conversation next, or send_message to a peer seat by name mid-turn to compare a number.'
                : 'You are the first seat to answer for this chart.';
        const userMsg = composeUserTurnMessage({
            contextBlock,
            fileBlocks,
            extraContext: [turnIntro, roomTranscript].filter(Boolean).join('\n\n'),
            traderQuestion: text,
        });
        const aiEntry: LiveEntry = {
            id: newId('a'), role: 'ai', text: '', tools: [], streaming: true,
            speaker: seat.name,
            at: Date.now(),
        };
        chatStore.mutate(sid, s => ({ ...s, entries: [...s.entries, aiEntry] }));
        // An agent's persona does not say it is one voice among several, so the panel line is always added.
        const panelMandate = `You are "${seat.name}" on a ${seats.length}-seat chart panel. Seats: ${seats.map(x => x.name).join(', ')}.`;
        // Per seat, because a panel can mix vision and text-only models. A text-only seat is told an image
        // exists, so it does not invent a reading of it.
        const seatContent = userContentWithImage(userMsg, imageAttachment, seatConfig.selectedModel);
        const messages: ChatMessage[] = [
            { role: 'system', content: systemPromptFor(seatBot, panelMandate) },
            { role: 'user', content: seatContent },
        ];
        let full = '';
        let seatFailed = false;
        // Seats start at different times, so each reports its own duration.
        const seatStartedAt: number | undefined = aiEntry.at;
        const seatActions: string[] = [];
        try {
            full = await runSeatTurn(deps, {
                sid,
                entryId: aiEntry.id,
                config: seatConfig,
                messages,
                mailboxSeat: seat.name,
                mailbox,
                hidePass: true,
                rawTraderQuestion: text,
                requireTools,
                onAction: line => seatActions.push(line),
                onMailSent: info => chatStore.mutate(sid, s => ({
                    ...s,
                    entries: s.entries.map(e => (e.id === aiEntry.id
                        ? { ...e, tools: [...e.tools, formatDmEventLine({ from: info.from, toLabel: info.to, text: info.text, toKey: info.to.toLowerCase(), round: 0 })] }
                        : e)),
                })),
            });
        } catch (e) {
            // Settle the row for a Stop as well as a failure: a row left streaming spins for the rest of the
            // session and keeps the store from saving. A Stop keeps what streamed; a failure adds the reason.
            seatFailed = true;
            const msg = e instanceof Error ? e.message : String(e);
            const aborted = controller.signal.aborted;
            chatStore.mutate(sid, s => ({ ...s, entries: s.entries.map(en => (en.id === aiEntry.id
                ? settleDockEntry(
                    {
                        ...en,
                        workedMs: workedMsFor(seatStartedAt),
                        ...(aborted && !en.text ? { text: '(stopped)' } : {}),
                    },
                    aborted ? 'stopped' : 'failed',
                    { ...(aborted ? {} : { error: msg }), hasText: !!en.text },
                )
                : en)) }));
        }
        spoken.push(seat.id);
        if (!seatFailed && isPassReply(full)) {
            // A pass is not a turn: drop the bubble and keep it out of what the others read.
            chatStore.mutate(sid, s => ({ ...s, entries: s.entries.filter(e => e.id !== aiEntry.id) }));
            continue;
        }
        for (const mentioned of parsePanelMentions(full, seats, seat.id)) {
            if (!spoken.includes(mentioned) && !pull.includes(mentioned)) pull.push(mentioned);
        }
        // The other seats see what this one changed (memory, skills, tools).
        const roomText = seatActions.length > 0
            ? `${full || '(no answer)'}\n\n[side-effects: ${seatActions.join('; ')}]`
            : (full || '(no answer)');
        room.push({ seatId: seat.id, text: roomText, synthesis: plan.isSynthesis });
    }
};
