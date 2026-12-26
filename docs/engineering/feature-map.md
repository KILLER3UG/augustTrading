# Feature map

**What this is.** For an agent (or a person) driving the running app: each feature, how to reach
it, and the `data-testid`s that address it. Drive it with `npm run control -- <command>`
(`scripts/control-august.cjs`): `start`, then `snapshot` to see what is on screen, then `click` /
`type` / `press` by testid, then `wait-turn` after a send.

`npm run check:docs` fails if a testid below no longer exists in `src/` — a renamed id has to be
renamed here in the same change. An id ending in `*` is built at runtime; the gate checks its
prefix.

## Shell

| Feature | Reach | Testids |
|---|---|---|
| Left rail (conversations) | always; Ctrl+B toggles | `shell-rail`, `shell-rail-collapse`, `nav-rail-toggle-header`, `rail-new-chat`, `rail-search`, `rail-watches`, `shell-conversations` |
| Desk / Chat layout | title bar, Alt+D | `layout-pill`, `layout-pill-desk`, `layout-pill-chat` |
| Desktop title bar | Tauri only | `desktop-titlebar`, `titlebar-slot`, `window-controls` |
| Account, activity, settings | rail foot | `nav-account`, `profile-menu-trigger`, `nav-activity`, `surface-switch-settings` |

## Analyze (`trade`, Alt+1)

| Feature | Reach | Testids |
|---|---|---|
| Ticker and price | top of the surface; inside the title bar on desktop (`data-in-titlebar`) | `ticker-bar`, `symbol-picker-trigger`, `hero-price`, `chart-head-funding`, `feed-status`; Details opens `ticker-details`, which below 1280px also holds the Plan, EMA and Guide chart toggles |
| Screener and market watch | the coin picker's foot | `screener-trigger`, `screener-panel`, `market-watch-toggle`, `market-watch-status` |
| Alerts (banner, sound, test) | Settings → Analysis | `settings-alert-banners`, `settings-alert-sound`, `settings-alert-test` |
| Chart | centre | `trading-chart`, `trading-chart-plot`, `chart-canvas-wrapper`, `chart-legend`, `last-price-tag`, `bar-countdown` |
| Chart toolbar | above the plot | `chart-candle-style`, `rail-undo`, `rail-redo`, `chart-object-tree-btn`, `chart-snapshot-btn`, `chart-focus-toggle`, `chart-settings-btn` |
| Drawing tools | left of the plot | `chart-tool-rail`, `rail-tool-cursor`, `rail-tool-trend`, `rail-tool-fib`, `rail-tool-rect`, `rail-tool-long-position`, `rail-tool-measure`, `rail-magnet`, `rail-lock-all`, `rail-trash-menu` |
| Price scale | right edge, bottom | `price-scale-pct`, `price-scale-toggle`, `price-scale-auto`, `chart-reset-view` |
| Paper trades | strip under the chart; marks on the candles | `paper-positions-strip`, `paper-positions-drawer`, `paper-positions-total`, `paper-history-row`, `paper-win-loss` |
| Order book strip | under the chart | `orderbook-drawer-strip`, `orderbook-drawer-spread` |
| Chart AI dock | right | `trade-dock`, `trade-chat-panel`, `autonomy-control`, `bias-chips`, `session-chip` |

## Agents (`agents`, Alt+4)

| Feature | Reach | Testids |
|---|---|---|
| Conversation | Alt+4 | `chat-reading-column`, `workspace-greeting`, `workspace-starters`, `welcome-show-chart` |
| Signals | in a reply | `signal-card`, `signal-direction`, `signal-entry`, `signal-stop`, `signal-target`, `signal-rr`, `signal-expand-*` |
| Desk tools | in a reply | `desk-tool-row`, `desk-tool-group-*`, `desk-scorecard` |

## Composer (both surfaces)

| Feature | Reach | Testids |
|---|---|---|
| Input and send | bottom | `composer-input`, `composer-model-and-send`, `composer-cancel` |
| Context | above the input | `composer-context-bar`, `composer-symbol-trigger`, `composer-timeframe-trigger`, `composer-context-ring`, `composer-model-chip` |

A turn is running while the conversation log (`role=log`) is `aria-busy`; `npm run control --
wait-turn` waits for it to end.

## Settings (`settings`)

Reach: `surface-switch-settings`, then a section, `settings-section-*` (the section's label,
lower-case and dashed). The Journal, Learning, Skills and Memory sections live here.

| Feature | Testids |
|---|---|
| Frame | `settings-content-pane`, `settings-back`, `settings-back-to-app`, `settings-help` |
| Journal | `journal-view`, `journal-stats-trigger`, `journal-empty-import` |
| Journal › Records | `trade-records`, `trade-record`, `trade-record-details`, `trade-record-save`, `trade-records-strategies`, `trade-records-csv`, `trade-records-md` |
| Learning | `learn-view`, `learn-signals`, `learn-skills`, `learn-memory`, `learn-analytics` |
| Memory | `memory-topics`, `memory-folder-cards`, `memory-export` |
