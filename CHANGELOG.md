# Changelog

All notable releases of August Trading. A release is a `v*` tag on `main`; CI builds and
verifies the installer from that tag (see `CONTRIBUTING.md` → Releases).

## v1.14.0 — 2026-12-28

Range: `v1.13.1..main`. Live watch on paper trades, a profile for each agent, agents managing settings, a real positions bar, and many corrected numbers.

### Added

- **Connected agents can manage August's settings:** with **Full** Agent access, Claude Code and other connected agents can read and change paper limits, analysis, journal, memory, prompt and model settings. Limits on real trades (risk, leverage, the session guard and exchange caps) appear on a card and change only when you confirm. Exchange keys, order approval and Agent access itself stay with you.
- **A profile for each agent:** a connected agent can set up its own profile with its own paper account, signals and memory. Stops, targets and waiting limits work for every profile, not only the one on screen, and moves missed while August was closed are caught up from candles.
- **Compare profiles:** the account menu switches profiles in one click and compares them side by side. The Trade Log and Records show all profiles or one, and paper trades appear with the profile that made them.
- **Shared memory:** a memory can be saved for every profile, not only one.
- **Paper trades drawer:** drag it to any height, and see margin and size on waiting limits.
- **Live watch on paper trades:** a new tab shows fills, R levels, profit given back, sudden BTC moves and prices near the stop or target as they happen. August's own model reviews each open paper trade and can move the stop closer, take a part or close it early. **Alert only** makes it just say so, and **Auto-watch: Off** stops the reviews. It uses your AI provider, within the hourly limit for background calls. Connected agents can wait for the same events with `paper_watch` or `august-cli watch-trades`.
- **Pre-trade rules an agent may override:** on a paper order, an agent with its own reasons can turn a blocked rule (correlated heat, chop breakout, extreme funding) into a warning. Stops, leverage and margin are still checked.
- **Replay practice and stop-loss optimizer:** practise on past charts one bar at a time with the coin hidden, and compare stop distances on data the test did not see.
- **Pre-entry danger check:** a strip on the desk warns about BTC direction, open interest and crowding across exchanges before you enter.
- **Training archive:** finished trades are kept with what happened after the exit, and can be exported for training. Journal adds a Pattern Edge view and a dataset quality check.
- **Real positions bar:** see and close real exchange positions in two steps. Bitget and OKX entries now need a stop-loss, and August checks that the exchange holds it. Closed trades from **Test & sync** go to the Trade Log.
- **Local CLI models:** use an installed Claude, Codex or Gemini command-line app as a text-only model (desktop).

### Fixes

- **Liquidation price:** the trade maths and the trade card now count the maintenance margin, like the paper account. At 100x they put it 1% away instead of 0.5%.
- **Naked POCs:** a level that price already traded through on a later day no longer counts as unvisited.
- **Last month's high and low:** late in a month they missed the first days of the previous month. The whole month counts now.
- **Drawing the key levels:** asking the AI to draw them put nothing on the chart. They are drawn now.
- **Yesterday's volume profile:** the AI's read compared yesterday's last price with the value area and called it the price now. It uses the newest candle.
- **Indicators read by the AI:** seventeen studies that gave wrong or non-standard values now follow the usual formulas, such as historical volatility, Connors RSI, Mass Index and ZigZag.
- **Levels on cheap coins:** Fibonacci levels the AI reads keep enough decimals on coins under $10. The detector results tool gives readable counts and percentages.
- **Chart summary in a full analysis:** the model now sees whether volume is rising or falling. It always read "flat". Highs, lows and swings of coins under $1 keep their decimals (0.12345 was cut to 0.123).
- **Orders placed from August close in the Trade Log:** **Test & sync** now puts the exchange's result on the row of the order, with its plan and strategy, instead of adding a second row and leaving the first one Open. Rows that were already doubled are joined while the exchange still lists the trade.
- **Stops and targets at your leverage:** open paper trades and waiting limits show the profit or loss on your margin at each stop and target. Hover to see the price move.
- August can now propose a change to a session-guard limit you never set yourself. It used to refuse, because it did not count the preset's number as the current value.
- **Current Claude models work on the Messages connection:** Opus and Sonnet 4.6 and later, Haiku 5 and Fable now get
  adaptive thinking and an effort level instead of the thinking budget and temperature they refuse. The composer's
  `off` sends the lowest effort, because these models cannot turn thinking off. Older Claude models keep the budget.
- **Native tools for Claude:** desk tools on the Messages connection are now real tool calls, on desktop and in the
  browser, instead of tags parsed out of the answer.
- **Room to think:** Claude's thinking counts against the output limit, so short limits are raised for these models. A
  model's own output limit in Settings still wins. The connection test no longer cuts them off before they answer.
- **A partial take-profit counts as a win:** when a paper trade hits a target and the rest stays open, it now counts at
  once in the win rate, the strategy scores, the win and loss counts and the exports, with the profit it banked after
  costs. It reads "Win so far" or carries a **Partial** tag. When the rest closes, the net of all parts decides, so a
  banked profit that the rest gives back ends as a loss. A part closed at a loss counts the same way.
- **Real trades on Binance and OKX are logged once:** a Binance position is now one trade with its net result after fees
  and funding, not one trade per exit. An OKX position synced after a partial close and again after the full close is
  updated instead of added twice. Rows that were already added twice are joined on the next **Test & sync**.
- **Learning reads one paper trade as one trade:** the trade autopsy counted every exit as its own trade, so a winner
  whose last part was stopped out was read as a win and a loss. Lessons still wait until the whole trade is closed.
- **Backups are complete:** restoring one also brings back August's memory, skill statuses and the pause.
- **Learning keeps what it saved:** trade review lessons survive a restart, deleted memories stay deleted, and a trade archive or memory list that cannot be read is no longer overwritten. Recorded turns for "Improve future August models" now save in the desktop app.
- **Backtests:** every minute is checked for a stop or target when the candles change size.
- **MACD on cheap coins** keeps its digits, so it counts in the analysis. The Journal shows the full price of cheap coins.
- **Sloped channels** are drawn through the points you placed.
- **Codex settings:** connecting no longer fails on a settings file with accents in a multi-line text.

### Changed

- Two capture switches in Settings that did nothing are gone.
- The code was reorganised into smaller files with clearer comments. It is meant to behave as before, apart from the changes listed here.

## v1.13.1 — 2026-12-26

Range: `v1.13.0..main`. Trade Log entry/exit indicator snapshots with win/loss pattern attribution, safer Binance Futures stop-loss sequencing and leftover exit cleanup, and faster tests + cached Rust CI.

### Added

- **Automatic background update fetch & download (desktop):** August now checks GitHub Releases automatically 10 seconds after launch and every 30 minutes while running, verifies and downloads new signed updates in the background, and lights up **Update vX.Y.Z · Restart** in the title bar so you only need to click **Restart**.
- **Entry & exit indicator snapshots + win/loss pattern attribution:** captures zero-lookahead closed-candle technical, volume/orderflow, multi-timeframe, and derivatives indicators at entry (`decision.indicatorsAtEntry`) and exit (`outcome.indicatorsAtExit`), computes entry→exit shifts (`indicatorDeltas`), derives deterministic win/loss pattern tags (`patternTags` + `whyWonOrLost`), displays a monochrome Entry → Exit comparison table in **Trade Log** and **Journal → Records**, and exports them in JSONL, CSV, and Markdown.
- **Safer Binance Futures orders & leftover stop cleanup:** arms the Binance stop-loss *before* sending the entry order, verifies stop status (`confirmed` / `unconfirmed` / `missing`) on the receipt, refuses a Binance entry without a stop-loss, and automatically sweeps August-tagged leftover stop/target orders on close and on **Test & sync**.

### Performance & Reliability

- **9× faster unit tests & 6× faster Rust runtime tests:** replaced real wall-clock sleeps in Binance Rust tests with a virtual clock, parallelized Windows loopback port checks in `agent_bridge`, built native test binaries once per run, shimmed `requestIdleCallback` in compaction tests, and added Cargo caching for `verify / rust` in CI.

## v1.13.0 — 2026-12-26

Range: `v1.12.5..main`. Real exchanges alongside Paper Trading, detailed Trade Records with CSV/MD/JSONL exports, and early trade closing.

### Added

- **Real exchanges alongside Paper Trading (desktop):** connect Bitget (v2 USDT-M Futures), Binance (USDT-M Futures), or OKX (v5 USDT Perpetual Swaps) in Demo/Testnet or Live mode under **Settings → Paper Trading**. Credentials are encrypted at rest via Windows DPAPI, unreachable by AI models or MCP agents, and every order requires explicit 2-step in-app approval (Preview & arm → Confirm).
- **Trade Records tab (`Journal → Records`):** one record per trade collapsing partial closes, strategy scoreboards, CSV and Markdown exports, post-hoc annotation tags (`(added after close)`), and editable lessons.
- **Richer Trade Log & AI training dataset:** planned R:R computed and backfilled on paper rows, profit in both dollars (`$`) and margin `%`, live tick excursions (MFE/MAE), factual exit/cost breakdown, leak-free `PaperEntryContext`, and one-click `JSONL` export.
- **Early trade closing:** partial early closes (`close_pct` 1–100%), break-even and trailing stop updates when in profit (`SL → BE`), automatic `profit_fade` protection on live ticks, automatic completed-candle `candle_invalidation` exits (e.g. 1h close below a level), and one-click `SL → BE` / `50%` buttons in the Paper trades panel.

## v1.12.5 — 2026-12-25

Range: `v1.12.4..v1.12.5`. August no longer reports paper orders that do not exist.

### Fixes

- A tool result that is too long now says what was held back and how much. An empty order list used to come back as
  "pendingOrders: 2", and the desk told the trader two orders were waiting.
- The paper account keeps your balance and every open trade in view when it is shortened. Written reasons and risk
  limits are held back first, and an agent can still read them in full.
- An order receipt keeps its fill line, the trade it just touched, and one funding total instead of a line per slot.
- Paper receipts print the real price on cheap coins. An entry at 1.235 read 1.24, and one at 0.00001111 read 0.

### Releases

- An outside price website being down no longer stops a release.

## v1.12.4 — 2026-12-25

Range: `v1.12.3..v1.12.4`. The chart's price labels no longer cover your paper trades.

### Fixes

- The high and low price labels on the chart no longer cover a paper trade's marks, its live profit or its result tag,
  and those marks stay inside the chart.

### Project rules

- Real orders may now be built, and the trader approves each one. Nothing is built yet: August still places no orders.

## v1.12.3 — 2026-12-25

Range: `v1.12.2..v1.12.3`. Paper trades show on the chart and in a live panel, and August no longer claims an alert it did not set.

### Added

- Paper trades are marked on the chart: where each one opened and closed, a win or loss tag with the money and the
  percentage, and the live profit on the entry line while it is open.
- A Paper trades panel under the chart shows the unrealized profit in dollars and as a percentage of the margin, with
  tabs for open trades, waiting limits and history.

### Fixes

- When August says an alert is armed and it is not, the reply now carries an "alert not set" notice.
- The price check no longer reads a drawing id ("#D20") or a distance in points as a price.
- `paper_account` prices every held coin. An open trade used to read $0 profit for agents.

### Faster

- Live order-book updates no longer redraw the whole trade screen.
- The checks before a release run side by side on GitHub.

## v1.12.2 — 2026-12-25

Range: `v1.12.1..v1.12.2`. The chart always opens on the recent candles, and no longer crashes on a timeframe switch.

### Fixes

- The chart opens on the recent candles when August starts on the Chat page. It used to open squeezed onto its whole
  history.
- When the first candle download fails, the chart opens on the recent candles once a retry works. It used to sit on the
  oldest candle and look empty.
- The positioning read no longer says "long liquidation" when open interest has not changed. It says flat, and
  the 24-hour change in open interest is filled in.
- Switching to a longer timeframe no longer breaks the chart when the live price arrives before the candles do.

## v1.12.1 — 2026-12-25

Range: `v1.12.0..main`. Live prices and liquidations work again, and switching coins is safe.

### Fixes

- Live prices, candles and the 24-hour ticker stream again. Binance moved the addresses, so August was falling back to
  slower reads.
- Switching coins no longer sets off a false price alert or removes the lines an agent drew. An old price no longer
  counts for an alert.
- Liquidations are back, heard live while August is open. For the first five minutes, or when the connection is down,
  August says it does not know yet. Totals are a minimum, because Binance sends at most one per coin per second.
- Funding is described and charged as Binance settles it: every 8, 4 or 1 hours, depending on the coin. Paper trades use
  the real settlements.
- A paper limit order placed from the chart uses your own risk and leverage. When the stop is very tight, it goes in
  smaller at the same stop and says so.
- Coins under a cent show their real price in the scanner and on the chart, not "0.01".
- The window no longer freezes while prices tick.
- Settings → Profile shows a found update with a Download button.

## v1.12.0 — 2026-12-24

Range: `v1.11.5..main`. August watches every USDT perp and tells you when a coin has a setup to check, with a banner
and a sound.

### Market watch and alerts

- Ask August "watch the market and tell me when there is a tradable setup", or press **Watch and alert me** in the
  screener. After each closed candle (15m, 1h or 4h) it reads every USDT perp and names the few that pass. An agent
  with full access can start the same watch.
- An alert is a banner and a sound inside August when you are using it, and a Windows notification when you are not.
  Click the notification to bring August back. Settings → Analysis turns each off and has a test button.
- While an alert or a background task is running, closing the window hides August to the tray, so it keeps watching.
- An alert is a setup to read, not a proven trade. Tested on about 14,000 past setups, no filter made money reliably
  after fees. When the exchange does not answer for enough coins, August says the result is unknown.

### Screener

- The screener is back, in the foot of the coin picker, and reads every coin.
- When you ask August or an agent for the best setups now, the whole market is read, in about 12 seconds. It stopped
  at the 30 to 100 biggest coins before.

### Fixes

- August's chat could not use three of its own tools: standing alerts, background tasks and the next-step buttons.
- The absorption reversal setup never triggered, because its rule asked for a candle that does not occur. It now looks
  at how far price moved from open to close.
- A second message sent while August starts waits for its own chat if you open another one, and a picture beside a
  command such as `/context` stays in the message box.

## v1.11.5 — 2026-12-24

Range: `v1.11.4..main`. Agents can read several timeframes at once and work while August is closed, and the trade
maths no longer uses the wrong coin.

### Agents

- One analysis can cover up to four timeframes: `analyze BTCUSDT --tf 4h,1h,15m`, or `timeframes` in
  `august_analyze`.
- With August closed, an agent can compare up to 20 coins (`scan`), read funding and open interest (`derivatives`)
  and get the full market structure (`quant structure`). The same three are tools in the MCP server. An exchange that
  does not answer is named and shown as unknown, never as zero.
- `watch` waits until a price is touched, or until a candle closes beyond it, and then says so. It places no orders.
- A large read no longer loses steps. August takes 8 requests at a time, and the agent client went over that.

### Accuracy

- `trade_math` without a coin used the one on your chart, so a plan for another coin was measured against the wrong
  volatility. It now asks for the coin when the entry is more than 25% away from the chart's price, and says so when
  it used the chart's coin.

### Display

- The age of an answer ("7h ago") keeps counting while August stays open.
- An update download shows whole percents.

## v1.11.4 — 2026-12-24

Range: `v1.11.3..main`. Bot chats show each message once, queued messages go out, and an agent can use everything
August can do in its own turn.

### Chat

- A chat with a bot shows each question and answer once. It showed both twice, and the bot read its history twice.
  Chats saved before this version show correctly too.
- A message you queue while August is answering is sent when the answer is done: once, in its own chat. It waits
  if you press Stop, or if the answer fails.
- Stopping a Full analysis no longer leaves its chat locked.
- A picture you attach in the first seconds after August starts goes out with its message.
- Full analysis in a bot chat is answered by the bot, with its own instructions.

### Agents (with full access)

- An agent can change the chart's timeframe and studies, record a declined trade, and see the chart as a picture.
- An agent can ask a chat or bot it names, start a new chat and run a Full analysis. The chat it asks opens on your
  screen, and what you were typing stays.
- An agent can read whole chats, with what was said on the Chat page.
- When an agent proposes a change (risk, a setting, a strategy, a rule, a session plan or a trade), you see its card.
  Before, the agent was told you would, and nothing showed. Only you can accept it.
- If you stop an agent's question, the agent is told so. It used to wait, and could get your next answer instead.

## v1.11.3 — 2026-12-23

Range: `v1.11.2..main`. Refreshing models also removes the old ones, private notes stay private, and agents can see
the rest of the desk.

### Chat

- A message sent in the first seconds after August starts no longer disappears. It waits until your workspace is
  open and then goes out, once. Before, the chat could go empty, or jump to another one while the answer landed out
  of sight.

### Models

- Refresh in the model menu removes the models a provider no longer offers. It only ever added new ones before.
  Models you set up yourself in Settings stay, and the menu says what was added, removed and kept.
- August asks Anthropic and Google for their whole model list, not only the first page. If a list still comes
  back cut off, nothing is removed from it and the menu says so.
- The automatic refresh in the background never removes a model.
- When the model you picked (or a bot's model) is gone, August answers with one that is still there and says which.
  It used to send your message to the missing model.

### Private notes

- A note marked private, or deleted, is no longer given out by the notebook map or by `recall`. Both could show an
  agent its name and text.
- August's own AI no longer gets such a note in its topic list, its notebook review, its idle memory review or its
  list of changed notes.
- A new note is never added inside a deleted one, where it would have been lost.

### Agents

- New read-only tool `desk_state`: a map of everything August holds, and the parts no tool could read before:
  alerts, plans and their results, tracked positions, declined trades, graded and refused signals, scans, your
  confirmed rules, background tasks, bots, chats, proposals that wait for you, the activity log and the limits
  in force. API keys, provider settings and private notes stay out of it.

## v1.11.2 — 2026-12-23

Range: `v1.11.1..main`. Fixes: what outside agents can see, and signals that were never graded.

### Agents

- An agent reads the trade journal the trader sees. It always got an empty trade log and risk check before.
  While the journal is still loading, the agent is told so.
- An agent can see the signals that are still open, with their levels.
- An update replaces the agent programs even while an agent is running one.

### Signals

- A signal older than 25 hours is graded on past prices. It used to stay open for good, and four of them
  stopped every newer signal from being graded.
- Prices that stop early or have a hole leave a signal open. They could be read as "never triggered".
- A loss counts from when the call ended. An old loss graded late no longer pauses new signals.

## v1.11.1 — 2026-12-23

Range: `v1.11.0..main`. Fixes: scan results that were lost, and prices that were read too early or not at all.

### Accuracy

- A half-finished candle is no longer read as a closed one. August downloads it again once it has closed.
- An exchange address that replies with nothing has not answered, so August tries the next one.
- With a 4h setup and a 5m trigger the auction read has enough Binance history for BTC's 1h trend, so a
  long on another coin is no longer held at `WATCH` for a missing trend.

### Learning

- A scan's 4h and 24h results wait for their hourly candle to close. Asked too soon, they were saved as
  "no result" for good. Grades already lost stay lost.
- Saving the same trade outcome again keeps its close time, so an old loss no longer restarts a losing streak.

## v1.11.0 — 2026-12-23

Range: `v1.10.0..main`. A neutral graphite desk, prices and alerts that read what was written, and a
deterministic auction read for the desk and for outside agents.

### Accuracy

- A worded price ("83k", "just under 83,000") is read as the price it names, and the verdict card says
  when August moved a level.
- An invalidation alert fires on its own price, read against the plan's entry. An indicator reading no
  longer counts as a price.
- A source counts only for the level it names; a mention of a level is not a source for it.

### Analysis

- August can read the auction (`amt_auction_snapshot`, `august-cli quant amt-snapshot`): value area,
  volume against spread, taker delta and BTC's state, from closed candles only, with every missing feed
  named. It explains why it waits. The entry rule behind it did not pass its 2020-2024 test
  (`docs/AMT_MASTER_PLAYBOOK.md`), so it is context, not a proven edge.
- A deterministic K2-CSMF-v2 trade gate, the same in TypeScript and Rust.
- The research and paper-trading desk lives in `quant/`, with a read-only results card in Settings.

### Desk

- The chrome is neutral graphite, and colour means who is speaking.
- One-click detection and setup of agent clients in Settings.
- A captured decision keeps the evidence it was built on, with secrets removed.

### Chat and learning

- Rewinding a chat, undoing it and the background summaries no longer cross each other.
- A remote skill pack imports whole or not at all, from its own origin and within a size limit.

## v1.9.3 — 2026-12-16

Range: `v1.9.2..main`. Outside agents get August's signal procedure, the indicator series come
from one module, and the four build tracks that closed the open-items register have landed.

### Outside agents

- Under full scope an agent draws, arms watches and presents plans on the live chart, and its
  `emit_signal` / `present_trade` is held until its session ran `trade_math` and a base rate.
- The signal procedure (market packet → structure → derivatives → base rate → `trade_math` →
  signal or refusal) ships word for word in both MCP servers, as the `signal_procedure` prompt,
  and as the `august-signal` skill. Settings shows where Claude Code, Codex and Antigravity take it.
- `npm run bench:agents` scores any agent harness on frozen past moments with no lookahead.

### Desktop

- With Agent access on, closing the window hides August to the tray so agents keep the desk.
- One August runs per Windows session; a second launch brings the running one back.
- Opt-in start at login, hidden in the tray (installed app only).

### Analysis and accuracy

- One indicator module: every EMA, SMA, RSI, ATR, MACD, Bollinger, VWAP, true-range and
  deviation the tools, packet and chips read comes from `chartIndicators`, so an agent's level
  matches the chart's. Levels that moved are pinned in `check:contracts`. Volume profile, pivots
  and swings still have more than one definition; which one is canonical is decided in
  `docs/plan/open-items.md`, not yet built.
- `trade_math` sizes from the trader's Settings when a call omits the budget.

### Interface

- Every tablist, radiogroup and menu keeps the keyboard contract its role promises; the symbol
  picker and `SelectMenu` announce the active row.
- Empty states offer the next step; lazy overlays show the shared skeleton while they load.
- A journal trade says what it taught the app; the weekly review card tells pending, failed,
  no-model and never-ran apart; the forged-tool count opens what it counts; Skills has one home.
- Surface, radius and status-tone tokens are used throughout and held by `check:palette`.
  `SurfaceTitle`, `SectionLabel` and `Button` primitives replace repeated markup.

### Fixes

- Backup: desktop profile files no longer leak into the preferences sidecar, and each desktop
  session store is carried once. Settings → Data round-trips on the desktop store, and the
  1.9.0 `userData` move is pinned by a test.
- The bridge stops only the listener its own effect started.
- Background compaction stores its digest on the conversation it summarised.

### Code health

- `src/App.tsx` is split into hooks and shell components; the unwired `runValidationGate`, the
  unused Try-in-chat hand-off and two dead "ATR" helpers are deleted.

## v1.9.2 — 2026-12-15

Range: `v1.9.1..main`. The first update delivered through the Tauri updater: a v1.9.1 install
offers it from Settings and verifies it against the release key.

### Self-hosting and the repo tools (O-165)

- `repo_setup` works in the Tauri shell. With the owner's `AUGUSTTRADING_CLONE_URL` set, the
  installed app clones it into `<appData>/harness-src`, runs `npm ci` and `npm run build` in the
  background, and serves that build on the same origin. The model never chooses the URL.
- An update replaces the installed bundle, never the clone. A clone built for another version is
  not served until `repo_setup` rebuilds it; `repo_info` › `servingReason` says why.
- `repo_list`, `repo_read`, `repo_edit` and `repo_apply` work on the active checkout. The path
  sandbox is ported to Rust (`src-tauri/src/repo_sandbox.rs`): it refuses links that leave the repo,
  the npm manifest, toolchain config, env and binary files, and Windows aliases such as
  `package.json.`. Every write keeps the old bytes under `.august-checkpoints/`. `repo_apply`
  runs typecheck (dev) or build + reload (self-hosted) as a background job the model polls.

### Analysis

- Opt-in quant engine: Settings can offer the K2-CSMF signal (`alpha_symbol_signal`,
  `alpha_market_scan` from a connected Agentic-Trading MCP server) as a verify tool. Off by
  default; when off, no profile, catalogue or `load_tools` call can reach it. It never gates or
  places a trade.

### Fixes

- A desk harness test created its `before_commit` rule at a fixed date and began failing once
  the rule's 14-day lifetime ran out; it now uses the real clock.

## v1.9.1 — 2026-12-09

Range: `03c3ff9d..6fb700cf`.

### Performance & prompt efficiency

- Entry chunk 515 kB → 451 kB via targeted lazy loading; the bundle ratchet is 465 kB in both
  `scripts/check-bundle.cjs` and CI.
- Static system prompt trimmed (1,662 → 1,487 tokens on standard/reasoning, 1,446 → 1,313 on
  compact_local); Turn-1 tools stay 24.
- `DeskToolsService.ts` split 9,776 → 1,687 lines across 11 modular `deskTools/*` files, with
  behavioural contract tests.

### Data integrity & learning loop (Wave A)

- `caseBook` is backed by a durable per-user IndexedDB archive (`august-case-book`), decoupled from
  the 150-row display ledger, with full backup/restore and `bench:harness --backup` parity.
- Background skill revision is gated on `memoryEnabled`, negative expectancy (`expectancyR < 0`)
  rather than raw hit rate, and a per-bucket (version, fills) cooldown.
- `memoryOffload` drains oldest-first and advances its watermarks only after writes succeed;
  bounded note pruning runs strictly after a successful create.

### State, security & UI hygiene (Wave B)

- `conversation_pins_v1` is wired into `saveSessions`, so pin-aware trimming protects pinned
  threads.
- Active-conversation resolution is unified: `profile.lastActiveConversationId` is authoritative
  and `trade_chat_active_v1` is a one-time cold-migration cache.
- DNS-rebinding SSRF is closed by a per-hop `assertSafeResolvedUrl` in Electron main, the MCP HTTP
  host and the Vite dev proxy, while literal loopback local model servers stay usable.
- `charter.md` / `surfaces.md` / `voice.md` reconciled with matte-monochrome `DESIGN.md`; Suspense
  skeletons unified into `LoadingFallback`; dead `useUIState` flags and unused request plumbing
  removed.

### CI hardening

- `test:fast` (process-isolated, Node 22 portable) and `check:palette` (0 violations) now run in
  the GitHub Actions verify action.

## v1.9.0 — 2026-12-07

Range: `1e424c1f..2f03875c`.

### Reliability & accuracy

- Wave 1–2 accuracy and isolation fixes: paper-vs-live trade isolation, MAE sign handling and the
  backup restore fixes.
- Matte-monochrome palette lock: zero forbidden hue utilities and zero backdrop blur in the chrome
  (`npm run check:palette` reads 0).

### Harness & local access

- Inbound Agent Bridge and the bundled MCP server / CLI (`august-mcp.cjs`, `august-cli.cjs`),
  both behind Settings → Data and a scope the trader chooses.
- Local model server management, the learning and review loops, and motion polish across the
  shell.

### Core hygiene (Phase 1)

- CVD and Wilder ADX converge on the canonical market cores (`orderFlowCore.deltaSeries`,
  `regimeCore`), so the desk tools and the market packet cannot disagree from the same candles.
- Read-only cross-store memory overlap check between the fact store (`profileMemory`) and
  `USER.md` / `MEMORY.md`; nothing is evicted silently.
- Shared in-memory proposal-store factory for the five confirmation/proposal stores.
- Verified dead modules pruned, plus a static `localStorage` ↔ `ExportService` backup audit so no
  preference key can miss a backup again.
- Architecture and surface docs reconciled with the shipped routes and budgets.

### Native outbound MCP client (Phase 2)

- Dependency-free Electron main-process JSON-RPC 2.0 host over `stdio` and Streamable HTTP.
- Tools discovered through deferred `load_tools` only — Turn-1 tools stay 24 and the static prompt
  budget does not move.
- Restricted seats and Plan Mode cannot call write-capable servers; tool output is fenced as
  `<<<AUGUST-UNTRUSTED>>>`; secrets are redacted from backup export.
- Matte-monochrome MCP servers card in Settings → Analysis.

### Market & fill truth (Phase 3A)

- Live vs paper equity basis is explicit and labeled everywhere it sizes or measures:
  `TradeProposalCard`, the conflict sensor and `<live_tape>`.
- Five-format idempotent RFC-4180 exchange CSV fill importer (Binance, Bybit, OKX, Hyperliquid,
  Generic) in Settings → Data; re-importing the same file adds zero rows.
- Unified public unauthenticated `ExchangeAdapter` across Binance USD-M, OKX Perps, Bybit Linear
  and Hyperliquid, with explicit `null` / `unavailable` instead of fabricated metrics.

### Empirical tuning & benchmark hardening

- Evidence-gated `recallHoldPasses`: `RECALL_HOLD_MIN_CASES = 6` plus Wilson separation from the
  direction base rate — noisy holds fall from 98% to 6% of decisions while an adopted desk rule
  still holds immediately.
- `0.6 ATR` clearance on close-confirmed triggers pulls whipsaw from 62% to 49% and lifts 1h
  follow-through to 0.539 ATR; the ATR deadband no longer swallows the breakout after a graze.
- Benchmark suite: local as-of tape cache (gitignored), transport and mid-body retries with
  counters, `AUGUST_EVAL_TEMPERATURE` / `--temperature` for reasoning-only gateways, and a 180 s
  per-call timeout so a stalled gateway retries instead of hanging.
