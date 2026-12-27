import type { ProviderConfig } from '../../../../types/provider';
import type { LoggedTrade } from '../../../../types';
import type { ToolAction } from '../../../../types/message';
import type { SignalMemoryRecipe } from '../../../../types/signal';
import type { SeatToolGrant } from '../../../../utils/toolKinds';
import type { ChartSnapshot } from '../../../../components/trade/chart/chartTypes';
import type { ChatMessage, ChatRequestOptions, ChatTurnResult } from '../../../providers/GenericProviderService';
import type { ChartDrawing } from '../../../trade/chartDrawings';
import type { FormingCandle } from '../../../trade/tradeChatContext';
import type { DeskStreamTurn, DeskToolCall, DeskToolDefinition, DeskToolResult, ToolPayload } from '../types';

/** What `runDeskToolLoop` needs. Fields that `DeskToolContext` also has are passed on to the tools as they are. */
export interface DeskToolLoopParams {
    config: ProviderConfig;
    messages: ChatMessage[];
    sendTurn: (config: ProviderConfig, messages: ChatMessage[], options?: ChatRequestOptions) => Promise<ChatTurnResult>;
    /** Used instead of `sendTurn` when given, so that text shows while it is being written. */
    streamTurn?: DeskStreamTurn;
    onTextDelta?: (delta: string) => void;
    onToken?: (delta: string) => void;
    /** The text shown so far was not the answer and has to be cleared. */
    onStreamReset?: () => void;
    options?: ChatRequestOptions;
    nativeTools?: boolean;

    defaultSymbol?: string | null;
    chartInterval?: string;
    chartLevels?: { label: string; price: number }[];
    chartDrawings?: ChartDrawing[];
    liveMarkPrice?: number | null;
    formingCandle?: FormingCandle | null;
    /** Read the price at the time of the call. The plain values above are from the start of the turn. */
    getLiveMarkPrice?: () => number | null;
    getFormingCandle?: () => FormingCandle | null;
    getChartSnapshot?: () => ChartSnapshot | null;
    trades?: LoggedTrade[];

    /** The chat this turn belongs to. The plan shown above the chat is stored under this id. */
    sessionId?: string | null;
    /** Stays the same when a turn is sent again, so that a trade isn't placed twice. */
    turnIntentKey?: string;
    /** Which stored tool results this turn may read. */
    artifactOwner?: string;
    /** The tools this seat may call. */
    allowedTools?: SeatToolGrant;
    /** A /plan turn: nothing may be written or executed. */
    planMode?: boolean;
    memoryEnabled?: boolean;
    memoryRecipe?: SignalMemoryRecipe;
    lastUserMessage?: string;
    /** Skills already opened for this turn, for example with `/<skill>`. */
    initialViewedSkills?: Array<{ slug: string; body: string; version?: string }>;
    /** Added to the end of the system prompt. */
    appendSystemNotice?: string;
    /** The first round must call a tool. */
    requireFirstToolRound?: boolean;

    /** Chart actions and messages to other seats. */
    extraToolDefs?: DeskToolDefinition[];
    /** Tools of connected MCP servers. */
    mcpToolDefs?: DeskToolDefinition[];
    /** Runs an extra tool. Null means that it isn't one. */
    executeExtraTool?: (call: DeskToolCall) => Promise<DeskToolResult | null>;

    /** A message that the trader typed while the turn was running, or null. */
    takeSteering?: () => string | null;
    onSteered?: (text: string) => void;

    /** A line for the list of tool activity. */
    onToolEvent?: (line: string) => void;
    /** A passing line about a slow call. Not kept. */
    onToolProgress?: (line: string) => void;
    /** The tool's own name, before it runs. The lines above only have its label. */
    onToolCall?: (name: string) => void;
    onToolStart?: (call: DeskToolCall) => void;
    onToolEnd?: (result: DeskToolResult) => void;
    /** The full answer of a tool, to store behind its line in the list. */
    onToolPayload?: (payload: ToolPayload) => void;
    /** A proposal or another lasting effect of a tool, to store on the message. */
    onToolAction?: (action: ToolAction) => void;
    /** The seat's name on those actions. */
    speaker?: string;
}
