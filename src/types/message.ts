// Message and conversation display types

import { MessageRole, TradeOutcome, DebateSpeaker } from './enums';
import { TradeAnalysis } from './analysis';
import type { ReasoningEffort, WireAuditEntry } from './provider';

export interface DebateTurn {
  speaker: DebateSpeaker;
  text: string;
  /** Public reasoning summary emitted by the model, when the provider supports it. */
  reasoning?: string;
  /** Counts from 1: opening statements, answers, questions, and last the verdict. Only in old debates. */
  round?: number;
  /** When this turn began. */
  createdAt?: string;
  /** Per-turn speed metrics: time to first token and
   *  output rate. Present on live-debate turns once measurable. */
  metrics?: {
    ttftMs?: number;
    tokensPerSec?: number;
  };
  /** FinCom disagree-or-commit markers parsed from this turn (Batch 4):
   *  the mandatory COMMIT:/DISSENT: skeleton each seat emits per peer.
   *  Feeds future conformity stats; absent on legacy turns. */
  fincom?: import('./learning').FinComMarker[];
  /** Addressed routing: the seats this turn was sent to, parsed
   *  from the speaker's REPLY-TO line. Absent = floor-wide (everyone reads). */
  to?: string[];
}

export interface Kline {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** In coins. The rest of the volume was sold. Older candles may not have it. */
  takerBuyVolume?: number;
}

export interface GroundingChunk {
  web: {
    uri: string;
    title: string;
  };
}

// Multi-Timeframe Confluence Data for UI display
export interface ConfluenceData {
  score: number;  // 0-100
  direction: 'bullish' | 'bearish' | 'neutral';
  strength: 'strong' | 'moderate' | 'weak';
  alignedSignals: string[];
  conflictingSignals: string[];
  timeframeCount: number;
}

/** Figures about one run. */
export interface RunStats {
  /** The id of the question. It links the run to the trades that came from it. */
  runId?: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** Gate confidence cap (0-1) applied during the run, if any. */
  gateCap?: number;
  /** Only in old messages. */
  promptVersion?: string;
  promptLane?: 'live' | 'control';
  /** The form of the debate. Only shown. */
  protocol?: string;
  /** The run saw the journal and the skills as they were at this time, in milliseconds. Without it, as they are now. */
  asOfMs?: number;
  /** First analyst's Monte Carlo win rate (%), if computed. */
  mcWinRate?: number;
  /** First analyst's Monte Carlo expected value (R), if computed. */
  mcEV?: number;
  /** How many analysts ran. */
  analystCount?: number;
  /** Which memories the run read, and how much. */
  memoryRecipe?: import('./signal').SignalMemoryRecipe;
  /** Similar setups in the past. */
  btMatches?: number;
  btWinRate?: number;
  btEV?: number;
  /** Which models ran, for how long and how much they wrote. */
  analysts?: RunAnalystStats[];
  promptTokens?: number;
  completionTokens?: number;
  costUsd?: number;
  /** The thinking level that was really used, not the setting: `auto` is replaced by what was picked. */
  effort?: ReasoningEffort;
}

/** One analyst's entry in the run ledger. */
export interface RunAnalystStats {
  /** `ProviderConfig.id`. */
  providerId: string;
  displayName: string;
  modelId: string;
  /** The role in the team. Only shown. */
  seatRole?: string;
  /** What a seat without a role looks at, such as "structure". */
  seatFocus?: string;
  /** Wall-clock time for the initial analysis call, ms. */
  durationMs?: number;
  /** Combined output size (final output + thought process), chars. */
  charsOut?: number;
  promptTokens?: number;
  completionTokens?: number;
}

export interface Message {
  id: string;
  role: MessageRole;
  text: string;
  createdAt: string; // ISO string timestamp for when the message was created
  images?: string[];
  imageSummaries?: string[];
  /** The text read from the chart picture, so that it isn't sent again. */
  ocrCache?: { texts: string[] };
  analysis?: TradeAnalysis;
  sources?: GroundingChunk[];
  postMortem?: string;
  postMortemCreatedAt?: string; // Timestamp for post-mortem analysis
  postMortemImages?: string[]; // To store screenshots from the post-mortem upload
  outcome?: TradeOutcome;
  ocrModelUsed?: string;
  correctedEntry?: string; // To store the user-provided correct entry price
  correctedStopLoss?: string; // To store user-provided corrected stop loss
  correctedTakeProfit?: string; // To store user-provided corrected take profit
  // By provider id.
  modelsUsed?: Record<string, string>;       // providerId → model id used
  thoughtProcesses?: Record<string, string>; // providerId → thought process text
  // Old messages can also hold `reasoningProcesses`. Only `messageTraceText` reads it. Don't add it back.

  debateTurns?: DebateTurn[]; // Holds the live debate conversation
  /** The answer is still being written. */
  isStreaming?: boolean;
  /** The run was stopped or failed. Without this, half an answer would look like a short one. */
  interrupted?: boolean;
  /** Transient live desk-tool feed: speaker -> the RECENT tool lines, joined
   *  with newlines and capped, because it is what a bubble shows WHILE the
   *  answer is still coming. The settled trail is `toolEvents`. */
  liveToolEvents?: Record<string, string>;
  /** One line per tool, in the order of the calls. All of them, unlike `liveToolEvents`, which is one text. */
  toolEvents?: string[];
  /** The id of the stored result for each line in `toolEvents`. Empty when a line has none. */
  toolIds?: string[];
  /**
   * The thinking level that each request asked for, and why when there was none. It shows whether a model didn't think
   * or wasn't asked to.
   */
  wireAudit?: WireAuditEntry[];
  /** Why the turn failed, in the provider's words. It is no answer. */
  error?: string;

  // Mode Tracking
  isLensMode?: boolean; // Was this analysis created with Analyst Lenses enabled?
  /** Failed-run retry: id of the user message whose prompt + charts can
   *  rebuild and re-dispatch the run (renders a Retry button on the error
   *  bubble). Undefined on successful runs. */
  retryOf?: { userMessageId: string };
  /** What the check against similar trades said. */
  patternMemoryGate?: PatternMemoryGateView;
  // Multi-Timeframe Confluence Score from Hybrid Intelligence
  confluenceData?: ConfluenceData;
  // Per-run execution summary (durations, gate cap, Monte Carlo snapshot)
  runStats?: RunStats;
  /** The composer slash-mode chip that produced this reply (persisted
   *  provenance: 'research' replies are pipeline reports, not chat). */
  composerMode?: 'research' | 'visualize';
  /** The trader pinned this setup. The name is old, but saved chats use it. August follows a pending setup either way. */
  watched?: boolean;
  watchedAt?: string;
  /** What happened while the setup was watched. */
  watchEpisodes?: WatchEpisode[];
  /** ── Bot Mode ──
   *  A user-role row that is a teammate DM (rendered as an envelope, not a
   *  user bubble). The target's turn runs from it; the reply wakes the
   *  sender with a `dmNotice` row in THEIR thread instead. */
  dmFrom?: boolean;
  /** Who sent the message and what they asked, so that it can be shown as a card. Older messages don't have it. */
  dmEnvelope?: {
    fromName: string;
    task: string;
    constraints?: string;
    expecting?: string;
  };
  /** A system notice produced by the DM machinery (reply wake-up, refusal,
   *  hop-cap hold). Rendered muted; never fed back into a model prompt. */
  dmNotice?: boolean;
  /** The bot had nothing to say. The row isn't shown. */
  hidden?: boolean;
  /** The room this message belongs to. A room that is made again gets a new id and starts empty. */
  roomId?: string;
  /**
   * The bot that wrote this. Without it an answer can only be matched by its model, and the main chat may use the same
   * one.
   */
  botId?: string;
  /** Notebook files / skills retrieved for this run (inspectable on the card). */
  memoryRetrieved?: Array<{ path: string; kind: string }>;
  /** How the closed trade looks at today's price. */
  todayReassessment?: TodayReassessment;
  /** What the trader thought before they saw the verdict. */
  userPriorCall?: UserPriorCall;
  /** The id of the plan. It links the plan, its watch and its result, and stops the same plan from being logged twice. */
  planId?: string;
  /**
   * The plan that the model presented. The card in both chats comes from this field. A normal import would make a
   * circle.
   */
  proposal?: import('../services/trade/proposedTrade').TradeProposal;
  /** A proposed fix of a result in the journal. Nothing changes until the trader confirms. */
  settlementCorrection?: import('../services/trade/settlementCorrection').SettlementCorrectionProposal;
  /** A proposed change to a running plan, or its close. Nothing changes until the trader confirms. */
  tradeAction?: import('../services/trade/tradeActionProposal').TradeActionProposal;
  /** A proposed start or end of a strategy. Nothing changes until the trader confirms. */
  strategyActivation?: import('../services/trade/strategyActivation').StrategyActivationProposal;
  /** The result of a statistics tool, shown as a card. */
  statsCard?: import('../services/trade/statsCard').StatsCardSnapshot;
  /** Ephemeral diagnostic snapshots for `/context`, `/doctor`, and `/compact`. */
  contextDiagnostic?: import('../services/trade/diagnosticsCore').ContextDiagnosticSnapshot;
  doctorDiagnostic?: import('../services/trade/diagnosticsCore').DoctorDiagnosticSnapshot;
  compactReceipt?: import('../services/trade/compactCore').CompactReceiptSnapshot;
  /** A proposed change to a risk limit. Nothing changes until the trader confirms. */
  riskChange?: import('../services/trade/riskChangeProposal').RiskChangeProposal;
  /** A proposed plan for the session. Nothing is active until the trader confirms. */
  sessionPlan?: import('../services/trade/sessionPlan').SessionPlanProposal;
  /** A proposed trading rule. It isn't active until the trader confirms. */
  ruleProposal?: import('../services/learning/tradeRules/ruleProposals').RuleProposal;
  /** A proposed switch of an AI setting. Nothing changes until the trader confirms. */
  aiSettingChange?: import('../services/trade/aiSettingProposal').AiSettingProposal;
  /** Persisted model side-effects: proposal tools and file
   *  creations this run produced, for the status rows on
   *  the bubble ("Saved to memory · N entries", "⚠ Memory write noted").
   *  Append-only; capped by the pipeline. */
  toolActions?: ToolAction[];
  /** The skills that the model was shown in this turn. */
  injectedSkills?: string[];

  /* A revert changes only the chat. Memories, skills, logged trades and watches stay. The turns that it takes off
     are kept in `Conversation.parked` and can come back. */
  /** Prompt texts this row carried BEFORE the trader edited it, oldest first.
   *  The live `text` is the newest version, so an unedited message has no key
   *  at all rather than an empty one. */
  edits?: import('../utils/messageVersions').PromptEdit[];
  /** Superseded generations of this ANSWER, oldest first. Written when a
   *  message is edited and re-run: the answer that was there before is a
   *  generation, not a deletion. */
  gens?: import('../utils/messageVersions').TurnSnapshot[];
  /** Which generation is being shown; absent means the newest. Read through
   *  `utils/messageVersions.ts` so the dock and the Chat surface cannot
   *  disagree about which answer is on screen. */
  gen?: number;
}

/** A committed pre-read call. `confidencePct` is the user's own
 *  0-100 belief that their direction plays out (TP before SL). */
export interface UserPriorCall {
  direction: 'Long' | 'Short' | 'Flat';
  confidencePct: number;
  /** ISO timestamp at commit (before the reveal). */
  createdAt: string;
}

export interface WatchEpisode {
  at: string;
  kind: 'watched' | 'unwatched' | 'autopilot' | 'logged' | 'price' | 'invalidation' | 'expired';
  detail: string;
}

/** Something that a model saved or changed, for the chat to show. */
export interface ToolAction {
  /** Wall-clock stamp (ISO) of when the action ran. */
  at: string;
  /** The seat/bot that ran it (speaker name). */
  speaker: string;
  /** Such as `amend_memory`. */
  tool: string;
  /** ok = accepted as a candidate/pending item; !ok = rejected/failed. */
  ok: boolean;
  /** short verb for the status row ("proposed", "amended", "created"). */
  verb: string;
  /** short human label of the target ("sketch-momentum", "notebook/edge_rules"). */
  label: string;
  /** Where a human reviews it ("Settings → AI Models", "Settings → Memory"). */
  review: string;
}

/** How the closed trade looks at today's price. */
export interface TodayReassessment {
  verdict: 'YES' | 'NO' | 'MAYBE';
  text: string;
  /** Current market price used for the reassessment (0 = unavailable). */
  price: number;
  createdAt: string;
}

/** The result of the check against similar trades, for the card and the journal. */
export interface PatternMemoryGateView {
  gateResult: 'PASS' | 'WARNING' | 'HALT' | 'REDUCE_SIZE';
  /** Human-readable reason (includes the emoji severity prefix). */
  reason: string;
  /** Questions the moderator was forced to address. */
  mandatoryQuestions: string[];
  /** The most similar trades. */
  historicalFailures: {
    coinName?: string;
    direction?: string;
    /** Display-only outcome label (the gate's synthesis uses its own set). */
    outcome?: string;
    /** Extracted lesson from the matched trade's post-mortem. */
    keyLesson?: string;
  }[];
}

export interface ImageMetadata {
  file: File;
  dataURL: string;
  summary?: string; // This will now be the minimal UI string
  fullAnalysisText?: string; // This will hold the full analysis payload text
  isLoading: boolean;
  ocrModelUsed?: string;
}

export interface LiveThoughts {
  [providerId: string]: string | null;
}
