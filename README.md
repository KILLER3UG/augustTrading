# August Trading

August Trading is a **local-first AI trading work harness for one trader**: a React + TypeScript
desktop/web app that does the trader's work — prep, scan, plan, manage, journal, review, improve —
around a single AI seat that reasons over the trader's notebook (skills + doctrine) and live market
data through a bounded set of tools.

**The agent proposes. Deterministic code checks. The trader decides.** Closed trades feed a
self-auditing memory loop that is re-verified against the trade journal; settlement is
human-confirmed today.

Code lives under [`src/`](src/). The full goal and the non-goals are in
[docs/product/goal.md](docs/product/goal.md).

## What it is (and what it is not)

August Trading combines **local Paper Trading** with optional, **trader-approved real/demo exchange
execution** on desktop (Bitget, Binance Futures, and OKX). Exchange API keys are encrypted at rest
in the local Windows DPAPI vault (`exchange-vault.json`) and are never included in backups or
readable by AI models or external agents. **No AI agent or MCP tool can access exchange keys or
place/approve a real order** — every real order requires your explicit 2-step preview and confirm
click inside the app. All market-data calls remain public endpoints. It is not financial advice.

Your journal, notebooks and drawings stay on your machine. When you send a message, that message plus
the market context for the instrument you are looking at is sent to **the AI provider you
configured**. See [PRIVACY.md](PRIVACY.md).

## How it works

```
trader sends → surface prompt (mandate + skills index + strategies + profile memory)
             → tool turn: the seat calls bounded desk tools (indicators, screener,
               market packet, chart view, journal, notebook recall, web search)
             → present_trade → zod-validated plan → deterministic gate
                (confidence cap, pattern memory, regime, volume)
             → the proposal card → THE TRADER DECIDES → R:R clamped at log time → journal
             → settlement reflection → lessons and skill documents the trader keeps
             → the next plan's context includes what the loop learned
```

- **The harness contract** (`src/constants/prompts/harnessContract.ts`) is the single source of
  truth for output and plan rules; prompts compose through `utils/composePrompt.ts` so the contract
  appears exactly once.
- **Memory** is a trader notebook (`services/learning/recall`): one narrative voice
  (doctrine), everything else ranked data under hard per-stage char budgets; the injection ledger
  records what the retrieval layer selected for each prompt.
- **Skills** are document folders (`skills/<slug>/SKILL.md` plus references, templates, scripts and
  assets). They are context, never a gate: a skill does not veto or size a trade. One pen writes
  them (`services/learning/skills/writeSkill.ts` › `writeSkillFile`), and a write that copies another
  skill is refused with the name of the skill to update instead.
- **Desk tools** (`services/analysis/DeskToolsService.ts`) give the seat bounded live tools
  (derivatives, order book, liquidations, BTC context, session, price snapshot, indicators,
  screener, Monte Carlo, web search) plus `recall` — pull-based search over the trader's notebook.

The loop, stage by stage: [docs/architecture/learning-loop.md](docs/architecture/learning-loop.md).

## The routes

August has three top-level routes; the record lives in Settings.

**Analyze** (`trade`, Alt+1) — the chart, the order book and the Chart AI dock. It reads; it never trades.
**Agents** (`agents`, Alt+4) — a roster of named bots, DMs and rooms over the same thread as the chart dock.
**Settings** (`settings`) — an overlay over the current route, in four groups: Setup, Analysis,
Learning and Account. It hosts the record as sections: **Journal** (`journal`), **Learning**
(`learn`), **Skills** (`skills`) and **Memory** (`memory`).

Anatomy and states: [docs/product/ux/surfaces.md](docs/product/ux/surfaces.md).

## Providers

There are no hardcoded provider/model constants. Providers are configured at runtime
(Settings → AI setup), stored in Preferences (`provider_configs_v1`, encrypted at rest on desktop via
Windows DPAPI), and every AI call goes through
`src/services/providers/GenericProviderService.ts` (chat_completions / messages / responses /
google wire formats, retry + timeout built in).

## Commands

```bash
npm run dev                 # dev server on port 3000
npm run build               # tsc --noEmit && vite build
npm run typecheck           # tsc --noEmit
npm run lint                # eslint, warnings capped by a ratchet
npm run check:contracts     # the pure-logic contracts (node only, no suite)
npm run check:docs          # doc links + symbol citations + gate names
npm run tauri:dev           # Vite dev server + the Tauri desktop window
npm run tauri:build         # Windows installer (local check; releases come from CI)
```

CI runs the type checks, the doc and contract gates, `lint`, `build`, and the three browser probes
(boot, render, skill-approval). A `v*` tag runs the release workflow: it builds the Tauri installer
once, verifies it, signs the updater manifest, and only then publishes it. Neither workflow builds
artifacts on a developer machine.

## Web demo

[vercel.json](vercel.json) builds the public demo: the normal web build with `VITE_DEMO_WORKSPACE=1`,
which opens a first-time visitor on a hand-written, labelled sample workspace
(`src/services/demo/demoWorkspace.ts` › `buildDemoProfile`). Where Binance cannot be reached,
the BTC chart shows made-up candles under a "Sample prices" label (`src/services/demo/demoCandles.ts` ›
`buildDemoCandles`). No other build sets the flag. The demo holds no API key: a visitor who wants a
live analysis connects their own model.

## Installing

The Windows installer opens on a license agreement — the MIT license plus a trading-risk
disclosure ([build/license.txt](build/license.txt)) — and installs per-user only after **I Agree**.
A silent install must accept it explicitly, or it exits with code 2 and installs nothing:

```powershell
August.Trading_<version>_x64-setup.exe /S --accept-license
```

Auto-updates skip the page: the agreement was accepted on first install.

## Layout

| Path | Contents |
|---|---|
| `src/App.tsx`, `src/index.tsx`, `src/index.css` | the app entry |
| `src/components/` | UI, one directory per domain (`trade/`, `journal/`, `agents/`, `learn/`, `chat/`, `settings/`, …) |
| `src/hooks/` | `useAnalysisPipeline` (the send path) + supporting hooks |
| `src/services/` | providers, learning (memory/skills), backtesting, trade, infrastructure |
| `src/constants/prompts/` | all model-facing prompts; `promptRegistry.ts` makes them user-editable |
| `src/schemas/` | zod boundary schemas for AI JSON |
| `src-tauri/` | the Tauri desktop shell (commands, verified auto-update, installer config) |
| `crates/` | Rust: `august-core` (pure logic), `august-runtime` (store, provider wire, agent bridge, MCP), `august-cli` |
| `agentClient/` | the skills an outside agent installs; the client itself is `crates/august-cli` (`august-cli.exe`, `august-mcp.exe`) |
| `shared/` | `providerAddress.cjs`, `providerRequestPolicy.cjs` and `reasoningFields.cjs`, the one JS wire policy for the renderer and dev proxy, with its Claude half in `claudeRequestPolicy.cjs` and `anthropicMessages.cjs` |

## Documentation

- **[docs/README.md](docs/README.md) — the reading path.** Start here.
- [docs/product/](docs/product/) — the goal and the UX: charter, surfaces, voice.
- [docs/engineering/](docs/engineering/) — gates and code conventions.
- [docs/plan/](docs/plan/README.md) — the working register: what is still open, with the evidence.
- [docs/architecture/](docs/architecture/) — the system map and the learning loop.

## License

MIT — see [`LICENSE`](LICENSE). Bundled third-party material is credited in
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
