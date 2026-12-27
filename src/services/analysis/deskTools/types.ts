import type { ChartSnapshot } from '../../../components/trade/chart/chartTypes';
import type { LoggedTrade } from '../../../types';
import type { ToolAction } from '../../../types/message';
import type { ProviderConfig } from '../../../types/provider';
import type { SignalMemoryRecipe } from '../../../types/signal';
import type { SeatToolGrant } from '../../../utils/toolKinds';
import type { SkillWriteReview } from '../../learning/skills/writeSkill';
import type { ChatMessage, ChatRequestOptions } from '../../providers/GenericProviderService';
import type { ChartDrawing } from '../../trade/chartDrawings';
import type { FormingCandle } from '../../trade/tradeChatContext';
import type { PanelMailbox } from '../PanelMailbox';

export interface DeskToolDefinition {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: {
            type: 'object';
            properties: Record<string, unknown>;
            required?: string[];
            additionalProperties?: boolean;
        };
    };
}

export interface DeskToolCall {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
}

export interface DeskToolResult {
    toolCallId: string;
    name: string;
    ok: boolean;
    content: string;
    skillIndexVersion?: string;
    skillRead?: { slug: string; version: string };
    /** The profile that this conversation uses from now on. */
    boundProfile?: string;
    /** The coin the data is about. It can differ from the one on the chart. */
    symbol?: string;
    /** A picture of the chart, for models that can see. It is sent with the next message. */
    imagePart?: { type: 'image_url'; image_url: { url: string } };
}

/** The full output of one tool call, for the row in the chat that opens to show it. */
export interface ToolPayload {
    /** Match rows by this id. Results arrive in another order than the calls. */
    toolCallId: string;
    name: string;
    /** The one line that a closed row shows. */
    label: string;
    ok: boolean;
    /** Where the full output is stored when it was shortened (`readToolArtifact`), else null. */
    artifact: string | null;
    /** Characters that the model saw, and the full length. Only when shortened. */
    kept?: number;
    total?: number;
    /** Empty when shortened, so that long output isn't stored twice. */
    text: string;
}

/** What `stallDetection` needs to know about a call that ran. */
export interface ToolCallOutcome {
    name: string;
    args: string;
    ok: boolean;
    refused: boolean;
    round?: number;
    /** The data could not be fetched. Trying again makes sense, so it doesn't count as a failure. */
    dataUnavailable?: boolean;
}

/**
 * What a handler returns when the executor still has to finish the call: apply the size budget, the live price stamps
 * and the cache. A handler that returns a `DeskToolResult` has finished the call itself.
 */
export interface DeskToolBody {
    content: string;
    /** How to read the next page. Added after the budget, so a long page can't cut it off. */
    pagingTail?: string;
}

/** Runs one tool. `fallback` is the coin to use when the model names none. */
export type DeskToolHandler = (
    call: DeskToolCall,
    context: DeskToolContext,
    fallback: string,
) => Promise<DeskToolResult | DeskToolBody>;

/** Handlers by tool name. */
export type DeskToolHandlers = Record<string, DeskToolHandler>;

/** What a tool handler knows about the turn that called it. */
export interface DeskToolContext {
    defaultSymbol?: string | null;
    skillReview?: SkillWriteReview;
    /** The conversation. Also fills in `${SESSION_ID}` in skill texts. */
    sessionId?: string | null;
    /** The turn whose running lookups this call may join (`prewarmKey`). Without it the call fetches for itself. */
    prewarmScope?: string;
    signal?: AbortSignal;
    /** Called once for each call that takes longer than `SLOW_CALL_NOTICE_MS`. */
    onSlowCall?: (label: string) => void;
    /** Called as each call finishes, before the others are done. */
    onResult?: (result: DeskToolResult) => void;
    trades?: LoggedTrade[];
    chartInterval?: string;
    chartLevels?: { label: string; price: number }[];
    /** What the trader drew on the chart. */
    chartDrawings?: ChartDrawing[];
    /** The live price and the forming candle when the turn started. */
    liveMarkPrice?: number | null;
    formingCandle?: FormingCandle | null;
    /** Read the same two now. Preferred, because a turn can last several rounds. */
    getLiveMarkPrice?: () => number | null;
    getFormingCandle?: () => FormingCandle | null;
    getChartSnapshot?: () => ChartSnapshot | null;
    /** What the seat may call (`seatAllows`); nothing when missing. The executor checks it, because a model that writes
     *  its calls as text can name tools that were never offered. */
    allowedTools?: SeatToolGrant;
    /** The turn that long results are stored for. Only that turn can read them. */
    artifactOwner?: string;
    /** The memory switch in Settings. When false, the memory tools refuse. */
    memoryEnabled?: boolean;
    /** The Hybrid Intelligence switch, as the "before" value of a proposed change. */
    hybridIntelligenceEnabled?: boolean;
    /** The trader's latest message. `forget` only works when it asks for something to be forgotten. */
    lastUserMessage?: string;
    /** An earlier round of this turn returned text from the web. `remember` is stricter then, because a web page could
     *  try to plant a fact. The tool loop sets it. */
    untrustedSeen?: boolean;
    /** The model and provider that were asked, stored with the signals. */
    modelName?: string;
    providerId?: string;
    /** Which kinds of memory the prompt contained. Stored with a signal, to compare results per kind. */
    memoryRecipe?: SignalMemoryRecipe;
    /** Skills read in this turn, in order. A signal is stored with the first one. */
    skillSlugsRead?: string[];
    /** Plan mode only reads: tools that write or trade refuse. */
    planMode?: boolean;
    /** The profile to work on. The active one when missing. */
    profileUsername?: string;
}

export interface DeskToolLoopResult {
    messages: ChatMessage[];
    finalText: string;
    reasoning: string;
    usedTools: string[];
    /** The trader sent a message during the turn, and the calls that had not run yet were skipped. */
    steered?: boolean;
    /** Characters saved in this turn by shortening old tool results. */
    microCompactChars?: number;
    /** Show `finalText` in place of what was streamed, because that contained a broken tool call. */
    repaintFinal?: boolean;
    /** The rounds ran out right after tools ran, so the model still has to answer. The caller asks once more. */
    endedWithToolCalls: boolean;
    /** An answer was cut off and then completed, so don't warn that it is incomplete. */
    recoveredFromTruncation?: boolean;
    /** Texts of the skills read in this turn, to put back when they are cut to fit the context window. */
    loadedSkills?: ReadonlyMap<string, string>;
}

/** Options of a streamed turn with tools. Fields that `DeskToolContext` has too mean the same. */
export interface StreamWithDeskToolsOptions extends ChatRequestOptions {
    defaultSymbol?: string | null;
    sessionId?: string | null;
    chartInterval?: string;
    chartLevels?: { label: string; price: number }[];
    chartDrawings?: ChartDrawing[];
    liveMarkPrice?: number | null;
    formingCandle?: FormingCandle | null;
    getLiveMarkPrice?: () => number | null;
    getFormingCandle?: () => FormingCandle | null;
    getChartSnapshot?: () => ChartSnapshot | null;
    /** Turns the tools on or off for this turn. Settings decide when missing. */
    enabled?: boolean;
    memoryEnabled?: boolean;
    lastUserMessage?: string;
    /** The tools that the focused goal allows. They only narrow what the seat may call. */
    goalAllowedTools?: string[];
    /** Text added to the last request after tools ran. */
    afterToolsNudge?: string;
    /** A line to show before and after the tools of a round. */
    onToolEvent?: (line: string) => void;
    /** A line to show for now and not keep. */
    onToolProgress?: (line: string) => void;
    /** Called with the tool's name for each call. */
    onToolCall?: (name: string) => void;
    onToolStart?: (call: DeskToolCall) => void;
    onToolEnd?: (result: DeskToolResult) => void;
    /** Called for each piece of the visible answer. */
    onToken?: (delta: string) => void;
    /** Called once when the tool loop ends. */
    onLoopMeta?: (meta: { recoveredFromTruncation: boolean; steered?: boolean; microCompactChars?: number }) => void;
    onToolPayload?: (payload: ToolPayload) => void;
    /** Takes a message that the trader sent during the turn. It is asked between calls: the calls that are left are
     *  then skipped, and the message goes to the model. */
    takeSteering?: () => string | null;
    /** Called when such a message was taken, so it can be shown in the chat. */
    onSteered?: (text: string) => void;
    memoryRecipe?: SignalMemoryRecipe;
    allowedTools?: SeatToolGrant;
    trades?: LoggedTrade[];
    /** Called for each result worth keeping as an action in the chat. `speaker` is empty, so fill in the seat's name. */
    onToolAction?: (action: ToolAction) => void;
    /** Runs the tools that change the open chart. They are only offered when this is given. Null means it is another
     *  tool. */
    executePanelTool?: (call: DeskToolCall) => Promise<DeskToolResult | null>;
    /** Takes a picture of the chart. `inspect_chart_image` needs it, and a model that can see. */
    captureChartPng?: () => string | null;
    /** Lets the seats of a debate send each other messages. */
    mailbox?: PanelMailbox;
    /** This seat's name in the mailbox. */
    mailboxSeat?: string;
    mailboxRound?: number;
    /** Called for each message that was delivered. */
    onMailSent?: (info: { from: string; to: string; text: string; round: number }) => void;
    /** The seat must use a tool before it speaks. For debates that start without live market data. */
    requireFirstToolRound?: boolean;
    /** The text streamed so far is not the answer. Clear it; the corrected one follows. */
    onStreamReset?: () => void;
    planMode?: boolean;
    /** Skills that are already open, for example because the trader typed `/skill-name`. */
    initialViewedSkills?: Array<{ slug: string; body: string; version?: string }>;
    /** The same for every retry of one turn, so that a retry doesn't repeat what a tool already did. */
    turnIntentKey?: string;
}

/** Streams the model's answer. The rest of the answer, such as tool calls, comes through the callbacks in `options`. */
export type DeskStreamTurn = (
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions,
) => AsyncGenerator<string, void, unknown>;
