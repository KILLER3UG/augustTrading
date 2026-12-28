import { DeskToolDefinition } from '../types';

export const ACTION_TOOL_DEFINITIONS: DeskToolDefinition[] = [

    {
        type: 'function',
        function: {
            name: 'emit_signal',
            description:
                'Emit a SIGNAL: a direction, entry, stop, target and expiry the harness records and later settles against the tape (OKX candles with a Binance cross-check). This places no trade and creates no journal row; the trader sees it in Journal → Signals.\n\n'
                + 'Emit checklist — every item must come from the packet or a tool result, never from memory:\n'
                + '1. STRUCTURE: which timeframe leads, and whether the higher timeframes agree or contradict.\n'
                + '2. LEVELS: the exact entry, the invalidation (stop) and the target — prices that exist on the chart you were shown.\n'
                + '3. DERIVATIVES: whether funding and open interest support or oppose the direction.\n'
                + '4. SESSION/CATALYST: what can move price inside the expiry before it is out of date.\n\n'
                + 'Signal rules: emit LONG when structure, the nearest level and derivatives agree upward and the target is at least 1R past the stop; emit SHORT on the mirror; emit NOTHING when the read rests on an absent fact — a missing packet, a stale price, a level you invented. "No signal" is a decision, not a failure.\n\n'
                + 'Conviction: rate the EVIDENCE you were shown on the rubric in the conviction parameter — never the outcome you hope for. If you cannot name which rubric level the evidence reaches, do not emit.',
            parameters: {
                type: 'object',
                properties: {
                    coin: { type: 'string', description: 'Instrument, e.g. BTCUSDT (default: the chart symbol).' },
                    direction: { type: 'string', enum: ['Long', 'Short'] },
                    entry: { type: 'number', description: 'Entry price.' },
                    stop: { type: 'number', description: 'Stop price (below entry for Long, above for Short).' },
                    target: { type: 'number', description: 'Target price.' },
                    expiresInMinutes: { type: 'number', description: 'How long the call stays live: 15-1440 minutes.' },
                    thesis: { type: 'string', description: 'One sentence on what the call rests on.' },
                    trigger: { type: 'string', description: 'The condition that arms the entry, as the trader would watch for it, e.g. "15m close back above 99,500 after the sweep". Omit when the entry is a plain resting limit.' },
                    evidence: { type: 'array', items: { type: 'string' }, description: 'The readings, levels or tool results behind it (1-8).' },
                    conviction: {
                        type: 'integer',
                        enum: [1, 2, 3, 4],
                        description: 'How strong the EVIDENCE is, on this rubric: '
                            + '1 = one timeframe leans, the levels are untested and the derivatives read is neutral or absent; '
                            + '2 = structure and one confirming level agree, derivatives neutral; '
                            + '3 = structure, levels and derivatives all agree and no higher timeframe opposes; '
                            + '4 = the whole checklist agrees AND the invalidation is a defined, near level — the call is falsifiable within the expiry. '
                            + 'Rate the evidence, never your confidence in the outcome.',
                    },
                    profile: { type: 'string', description: 'Optional profile name (e.g. "codex", "gemini", "claude") to record this signal in (defaults to active/bound profile).' },
                },
                required: ['direction', 'entry', 'stop', 'target', 'expiresInMinutes', 'thesis', 'evidence'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'repo_read',
            description:
                'Read a file from August\'s OWN checkout — the dev checkout (AUGUSTTRADING_REPO) or the installed app\'s self-hosted clone. Omit path to list the root; repo_read with no checkout returns repo:info. Sandboxed to the repo — node_modules, .git, dist, .env and binaries are refused. Read before repo_edit.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Repo-relative path, e.g. src/services/signals/signalResolver.ts. Omit to list the root.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'repo_edit',
            description:
                'Replace ONE text file in August\'s OWN checkout with the full new content (the dev checkout, or the installed app\'s self-hosted clone). Read the file first. Every write checkpoints the previous bytes under .august-checkpoints; call repo_apply to typecheck (dev) or build and reload (installed) before telling the trader it works. Use this when the trader asks you to change how August itself behaves. It runs only while the trader has self-modification switched on (Settings → Usage); with that switch OFF this call is refused and says so.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Repo-relative file path to replace.' },
                    content: { type: 'string', description: 'The COMPLETE new file content (not a diff; empty content is refused).' },
                },
                required: ['path', 'content'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'repo_apply',
            description:
                'Apply and prove the current source of August\'s checkout. In dev it runs the typecheck gate; in the installed self-hosted app it runs the build and reloads the window onto it. Returns ok plus the tail of the output. A failure means the edit is not applied — fix it, do not report success. Refused while the self-modification switch is OFF.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'repo_setup',
            description:
                'INSTALLED APP ONLY, one time: clone the owner-configured August repository (AUGUSTTRADING_CLONE_URL) into the app data folder, install dependencies, build it, and switch the window onto that build. This is what makes the app self-hosted like a Hermes install. It STARTS a background job and returns at once (the job takes minutes): call it again to read setup.step and setup.ok, and do not report success until setup.ok is true. After an app update the checkout is not served until it is rebuilt for the new version. It takes NO arguments — the URL is configured by the owner, never by the model.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'correct_trade_outcome',
            description:
                'Propose a CORRECTION to one journal row\'s settlement — its outcome (win/loss) and/or its PnL. Use when the record is wrong: a row still pending that actually resolved, a PnL that contradicts the fill, a settled row whose outcome is backwards. The proposal is shown to the trader as a card and NOTHING changes until they confirm it — this call records a proposal, it does not write the row. Take the trade id from get_trade_log; never invent one. State the reason: it is printed on the card.',
            parameters: {
                type: 'object',
                properties: {
                    tradeId: { type: 'string', description: 'The journal row id, exactly as get_trade_log returned it.' },
                    outcome: { type: 'string', enum: ['WIN', 'LOSS'], description: 'The outcome you say is right. Omit to leave the outcome alone.' },
                    pnlAmount: { type: 'number', description: 'Corrected PnL in the row\'s own captured unit ($, or leveraged %).' },
                    pnlPercent: { type: 'number', description: 'Corrected PnL as a percentage, when the row carries one.' },
                    correctedEntry: { type: 'number', description: 'The entry price the tape shows — for a row logged at a price the fill contradicts, or an entry the tracker missed.' },
                    reason: { type: 'string', description: 'Why the record is wrong — printed on the confirmation card.' },
                },
                required: ['tradeId', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_trade',
            description:
                'GATED. Propose moving the entry, the stop or the targets on a plan the trader has ARMED, or on a trade logged from one. Take the planId from the armed-plan list in this conversation — never from memory, and never invent one. Nothing moves on the chart or in the journal until the trader confirms the card: this call RECORDS a proposal, and the reason is printed on that card. Pass only the fields that change.',
            parameters: {
                type: 'object',
                properties: {
                    planId: { type: 'string', description: 'The armed plan id exactly as the conversation lists it.' },
                    entry: { type: 'number', description: 'New entry price.' },
                    stopLoss: { type: 'number', description: 'New stop-loss price.' },
                    takeProfits: { type: 'array', items: { type: 'number' }, description: 'Replacement targets, in order (1-5).' },
                    reason: { type: 'string', description: 'Why this level moved — shown on the confirmation card and kept in the record.' },
                },
                required: ['planId', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'close_trade',
            description:
                'GATED. Propose closing an armed plan, or a trade already logged from one. The position and its journal row stay open until the trader confirms the card — this call records the proposal and nothing else. Give the reason: it goes on the card and into the record.',
            parameters: {
                type: 'object',
                properties: {
                    planId: { type: 'string', description: 'The armed plan id exactly as the conversation lists it.' },
                    reason: { type: 'string', description: 'Why it is being closed — shown on the confirmation card and kept in the record.' },
                },
                required: ['planId', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'run_review',
            description:
                'Run a review and put its findings into this conversation as chat turns: weekly or monthly over the journal, or one trade\'s post-mortem. READ-ONLY on the notebook, risk settings and journal rows — it records ONE candidate lesson per trade review (a single trade is never a rule) and prunes expired learned rules, and changes no journal row. Pass tradeId for scope "trade".',
            parameters: {
                type: 'object',
                properties: {
                    scope: { type: 'string', enum: ['weekly', 'monthly', 'trade'], description: 'What to review.' },
                    tradeId: { type: 'string', description: 'Required for scope "trade": the journal row to review.' },
                },
                required: ['scope'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_risk_change',
            description:
                'GATED. Propose changing ONE risk limit or the session-guard preset: risk per trade (%), default leverage, the minimum-edge floor (R), the daily-loss limit (%), the max trades per day, or the guard preset. Nothing changes on this call — it RECORDS a proposal the trader confirms on a card. Tightening a limit confirms in one tap; LOOSENING one prints the before/after and needs the trader to confirm it explicitly. The current value is stamped onto the card automatically — state the reason, not the old number.',
            parameters: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        enum: ['riskPercent', 'defaultLeverage', 'minEdgeR', 'guardDailyLossPct', 'guardMaxTradesPerDay', 'guardStreakPause', 'guardPostLossCooldownMin', 'guardPreset'],
                        description: 'Which limit to change.',
                    },
                    value: {
                        type: ['number', 'string'],
                        description: 'The proposed new value. Numbers for every limit; for guardPreset the string "default" (tight) or "ftmo" (loose).',
                    },
                    reason: { type: 'string', description: 'Why the limit should move — printed on the confirmation card and kept in the record.' },
                },
                required: ['target', 'value', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_ai_setting_change',
            description:
                'GATED. Propose toggling one AI-behavior capability: Hybrid Intelligence (live market data in the prompt) or Desk Tools (live desk calls before the brief). Nothing changes on this call — it RECORDS a proposal the trader confirms on a monochrome card. Turning a capability OFF tightens and confirms in one tap; turning it ON prints the before/after and needs an explicit second confirm. The current value is stamped onto the card automatically — state the reason, not the old value.',
            parameters: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        enum: ['hybridIntelligence', 'deskToolsEnabled'],
                        description: 'Which capability to toggle.',
                    },
                    value: { type: 'boolean', description: 'true to turn the capability ON, false to turn it OFF.' },
                    reason: { type: 'string', description: 'Why the capability should move — printed on the confirmation card and kept in the record.' },
                },
                required: ['target', 'value', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_strategy_activation',
            description:
                'GATED. Propose ACTIVATING or RETIRING one strategy plan: activate puts the plan\'s rules in front of every seat from the next turn (it joins the active-strategies context); retire takes them out (the record stays for evidence). Nothing changes on this call — it RECORDS a proposal the trader confirms on a card. The plan\'s current status is stamped onto the card automatically — state the reason, not the old status. Slugs come from get_notebook_map (the strategies folder).',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'The plan\'s slug (its notebook file name without .md), e.g. "btc-range-reclaim".' },
                    action: { type: 'string', enum: ['activate', 'retire'], description: 'What to do with the plan.' },
                    reason: { type: 'string', description: 'Why the plan should move — printed on the confirmation card and kept in the record.' },
                },
                required: ['slug', 'action', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_session_plan',
            description:
                'GATED. Propose the PLAN FOR THE SESSION: the focus pairs, the bias, the invalidation conditions, and how many trades and how much R may be risked. Nothing is active on this call — it RECORDS a proposal the trader confirms on a card. State a reason the trader can read; the desk never activates a plan itself.',
            parameters: {
                type: 'object',
                properties: {
                    focusPairs: { type: 'array', items: { type: 'string' }, description: 'One or more instruments to watch this session.' },
                    sessionBias: { type: 'string', enum: ['Long', 'Short', 'Neutral', 'Selective'], description: 'The directional bias for the session.' },
                    invalidations: { type: 'array', items: { type: 'string' }, description: 'What would prove the read wrong.' },
                    maxTrades: { type: 'integer', description: 'Maximum trades allowed this session, 1-20.' },
                    maxLossR: { type: 'number', description: 'Maximum total loss allowed this session, in R, 0.5-10.' },
                    notes: { type: 'string', description: 'Optional short note shown on the card.' },
                    dateKey: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Optional session date this plan bounds (YYYY-MM-DD); defaults to today.' },
                    reason: { type: 'string', description: 'Why this plan — printed on the card and kept in the record.' },
                },
                required: ['focusPairs', 'sessionBias', 'invalidations', 'maxTrades', 'maxLossR', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_rule_change',
            description:
                'GATED. Propose promoting a candidate lesson into a TRADING RULE. Refused unless at least TWO distinct trades support it and the when/action use only facts knowable at entry — information visible only after resolution (outcome, MAE/MFE, a stop touched then reversed) is hindsight and is refused. Nothing changes on this call: it RECORDS a proposal the trader confirms on a card. The rule expires automatically after its TTL in days or new trades.',
            parameters: {
                type: 'object',
                properties: {
                    patternKey: { type: 'string', description: 'Stable key for the recurring pattern this rule addresses.' },
                    title: { type: 'string', description: 'Short title for the rule.' },
                    when: { type: 'string', description: 'The entry-time condition, using only facts knowable before entry.' },
                    action: { type: 'string', description: 'What to do when the condition recurs.' },
                    direction: { type: 'string', enum: ['tighten', 'loosen'], description: 'Does this tighten or loosen discipline? Loosening needs a second confirm.' },
                    quadrant: {
                        type: 'string',
                        enum: ['good_call_good_luck', 'good_call_bad_luck', 'bad_call_good_luck', 'bad_call_bad_luck'],
                        description: 'The review quadrant this lesson came from.',
                    },
                    knowableAtEntry: { type: 'array', items: { type: 'string' }, description: 'Facts available before entry — the only evidence a rule may use.' },
                    visibleOnlyAfterResolution: { type: 'array', items: { type: 'string' }, description: 'Facts excluded from the rule; shown on the card as excluded.' },
                    tradeIds: { type: 'array', items: { type: 'string' }, description: 'Distinct journal trade ids supporting the rule (>= 2).' },
                    reason: { type: 'string', description: 'Why this rule should be promoted.' },
                    ttlDays: { type: 'integer', description: 'Optional expiry in days (default 14).' },
                    ttlTrades: { type: 'integer', description: 'Optional expiry in new trades (default 20).' },
                },
                required: ['patternKey', 'when', 'action', 'direction', 'quadrant', 'knowableAtEntry', 'visibleOnlyAfterResolution', 'tradeIds', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'refresh_journal_review',
            description:
                'Re-run the journal AI review (pattern memory, confluence, per-model attribution, insights) from the current trade log — the same synthesis that runs automatically after every logged trade. Use when the trader asks for a fresh read of their own record, or after a correction, without making them press the regenerate button in the Journal section. The refreshed synthesis lands in the Journal; this tool writes no rows and settles nothing.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'paper_account',
            description:
                'READ-ONLY snapshot of the LOCAL simulated paper account: equity, cash, free margin, unrealized PnL, realized PnL today, daily drawdown %, kill-switch state, open positions, pending limits, risk limits and `recentTrades` (the last finished trades by close time; one whose `lesson` is missing needs paper_order annotate). Pass `profile` to inspect another profile (e.g. "codex", "gemini", "claude"). Nothing here is a real exchange balance — August holds no keys and places no orders. Returns zero state change.',
            parameters: {
                type: 'object',
                properties: {
                    profile: { type: 'string', description: 'Optional profile name to inspect (defaults to active/bound profile).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'paper_order',
            description:
                'Place ONE order in the LOCAL simulated paper broker. Actions: open_market, open_limit, modify_sl_tp, close, cancel, annotate — nothing else. Every trade is documented: an entry needs `strategy` and `thesis`, and should carry `timeframe`, `evidence` and `cancel_if`. After a trade ends, use annotate with its position_id to write the `lesson`; annotate only fills blanks (and marks pre-trade fields added after close), so a saved reason cannot be rewritten. The broker fills from public L2 depth (or a flagged conservative fallback), charges maker 0.02%/taker 0.05% on full notional, enforces a 1% risk cap, 10x leverage cap, 3 concurrent positions and a 3% daily drawdown kill-switch, and refuses any violation with a structured receipt and ZERO state change. You CANNOT edit equity, risk caps, closed trades or reset the account — only the trader can, in Settings. A mere limit touch never fills; liquidation needs a MARK-price breach. Use paper_account first to size against live equity. This is a simulation, never a real execution.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['open_market', 'open_limit', 'modify_sl_tp', 'close', 'cancel', 'annotate'], description: 'The one operation to perform.' },
                    symbol: { type: 'string', description: 'USDT perpetual symbol, e.g. BTCUSDT. Validated against the live universe.' },
                    side: { type: 'string', enum: ['long', 'short'], description: 'Direction for open_market / open_limit.' },
                    risk_pct: { type: 'number', description: 'Percent of paper equity to risk at the stop. Cannot exceed the 1% cap.' },
                    notional_usd: { type: 'number', description: 'Gross USD notional. Alternative to risk_pct; still checked against the risk cap.' },
                    leverage: { type: 'integer', description: 'Isolated leverage, 1 to the configured cap (default 10).' },
                    entry_price: { type: 'number', description: 'Reference entry for market orders, or the exact resting price for open_limit.' },
                    stop_loss: { type: 'number', description: 'Required on entries. Must be below entry for long, above for short.' },
                    take_profits: { type: 'array', items: { type: 'number' }, description: 'Optional resting maker targets, on the correct side of entry.' },
                    position_id: { type: 'string', description: 'Required for modify_sl_tp, close and annotate (open or finished trade).' },
                    order_id: { type: 'string', description: 'Required for cancel, and for annotate on a limit that has not filled.' },
                    skill_slug: { type: 'string', description: 'Optional playbook attribution carried into the settled journal row.' },
                    strategy: { type: 'string', description: 'Required on entries. The setup in plain words, the same name every time you use it, e.g. "Trendline retest".' },
                    thesis: { type: 'string', description: 'Required on entries. Why this trade, here, now. Kept in the trade record.' },
                    timeframe: { type: 'string', description: 'The chart the setup was read on, e.g. 15m.' },
                    evidence: { type: 'string', description: 'What supports it and what speaks against it, with sample sizes.' },
                    cancel_if: { type: 'string', description: 'What would call the trade off before or after the fill.' },
                    close_pct: { type: 'number', description: 'close only: percentage of the open position to close (1-100, default 100 for full close, e.g. 50 to trim half early).' },
                    close_reason: { type: 'string', description: 'Optional reason for closing early (profit fade, invalidation, etc.).' },
                    profit_fade: {
                        type: 'object',
                        description: 'Optional deterministic early-exit rule: once unrealized gain reaches activate_at_r (R), auto-close close_pct% (default 100) if profit gives back giveback_pct% of the peak.',
                        properties: {
                            activate_at_r: { type: 'number' },
                            giveback_pct: { type: 'number' },
                            close_pct: { type: 'number' },
                        },
                        required: ['activate_at_r', 'giveback_pct'],
                        additionalProperties: false,
                    },
                    candle_invalidation: {
                        type: 'object',
                        description: 'Optional deterministic early-exit rule: auto-close close_pct% (default 100) when a COMPLETED candle of interval (5m/15m/1h/4h) closes below/above price (e.g. 1h close below 1.2271).',
                        properties: {
                            interval: { type: 'string', enum: ['5m', '15m', '1h', '4h'] },
                            direction: { type: 'string', enum: ['below', 'above'] },
                            price: { type: 'number' },
                            close_pct: { type: 'number' },
                        },
                        required: ['interval', 'direction', 'price'],
                        additionalProperties: false,
                    },
                    lesson: { type: 'string', description: 'What the finished trade taught (annotate or close).' },
                    override_gates: { type: 'boolean', description: 'Treat heuristic pre-trade gates (correlated heat, chop breakout, extreme funding) as baseline advisory signals instead of hard blocks when your own independent analysis justifies the trade (explain why in thesis). Mechanical safety checks (inverted SL/TP, leverage cap, free margin) always apply.' },
                    profile: { type: 'string', description: 'Optional profile name (e.g. "codex", "gemini", "claude") to place/manage this paper order in. Must already exist (call profile_create first).' },
                },
                required: ['action', 'symbol'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'paper_watch',
            description:
                'Live WebSocket trade watcher ("Eyes + Brain") for simulated paper trades across profiles. Actions: "wait" (waits up to 48s and wakes immediately in <1s when a real event occurs: order_filled, position_closed, r_milestone, sl_proximity, tp_proximity, profit_giveback, btc_shock, candle_close, or supervisor_action), "status" (non-blocking snapshot of recent live events, cursor, open positions & Active Trade Supervisor state), or "configure" (turn the in-app Active Trade Supervisor ON/OFF, set full-auto vs alert-only, candle review timeframe 5m/15m, or BTC shock % for a profile). External agents can also run `august-cli watch-trades --profile <name>` in the background at zero tokens to wake reactively on live events.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['wait', 'status', 'configure'], description: 'Operation: wait (long-poll for next event), status (recent events + config), or configure (update supervisor settings).' },
                    profile: { type: 'string', description: 'Profile name (e.g. "Gemini", "claude", or "all" for wait/status). Defaults to bound/active profile.' },
                    symbol: { type: 'string', description: 'Optional symbol filter (e.g. "BNBUSDT").' },
                    since_seq: { type: 'integer', description: 'Event cursor from a prior paper_watch call; returns only events with seq > since_seq.' },
                    timeout_sec: { type: 'integer', description: 'wait only: seconds to block waiting for the next live event (1–48, default 45).' },
                    limit: { type: 'integer', description: 'status only: max recent events to return (1–30, default 20).' },
                    enabled: { type: 'boolean', description: 'configure only: enable/disable the in-app Active Trade Supervisor for this profile.' },
                    auto_manage: { type: 'boolean', description: 'configure only: true = execute paper actions automatically (full auto); false = alert-only.' },
                    candle_review_tf: { type: 'string', enum: ['5m', '15m'], description: 'configure only: closed candle cadence that wakes the supervisor.' },
                    btc_shock_pct: { type: 'number', description: 'configure only: BTC 5m adverse move % that triggers an urgent altcoin shock alert (0.15–2.0).' },
                    min_cooldown_sec: { type: 'integer', description: 'configure only: minimum seconds between non-urgent supervisor LLM checks per position (15–600).' },
                },
                required: ['action'],
                additionalProperties: false,
            },
        },
    },
];
