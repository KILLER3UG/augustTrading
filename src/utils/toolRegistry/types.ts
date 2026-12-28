/** What the app knows about one tool. Every list of tool names in `utils/toolKinds.ts` is read from these fields. */

export type ToolKind = 'read' | 'search' | 'compute' | 'draw' | 'write' | 'present' | 'other';

export interface ToolRegistryEntry {
    name: string;
    /** The name shown in the chat, also how a saved chat line finds its tool again. */
    label: string;
    kind: ToolKind;
    /** What the status line says while the tool works. */
    activity: string;
    /** The desk's own chat gets it (`DESK_TOOL_NAMES`), and a skill may name it. */
    deskGrant?: boolean;
    /** Older names of the tool, shown with the same label. */
    aliases?: readonly string[];
    /** Older labels, still found in saved chats. */
    labelAliases?: readonly string[];
    /** Its answer may be reused for a short time. Only for market reads, never after something was written. */
    cacheable?: boolean;
    /** Holds candles: the live price is added to a reused answer, which is kept only until the 5-minute candle closes. */
    stamped?: boolean;
    /** Not offered while the profile's memory is off. */
    memoryGated?: boolean;
    /** The answer holds text from outside the app, so it is marked as data and not as instructions. */
    untrusted?: boolean;
    /** It changes something, so it runs one after another and never beside other tools. */
    stateful?: boolean;
    /** Its result gets its own line under the answer, e.g. "Saved ..." or "signal failed". */
    actionable?: { verb: string; failNoun?: string };
    /** Part of the market tools. */
    marketTool?: boolean;
    /** Counts as looking at the market, also when it is no market tool. */
    marketRead?: boolean;
}
