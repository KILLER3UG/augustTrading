# AGENTS.md

**This file is the router.** Read it, then follow the reading path in [docs/README.md](docs/README.md).

| Read | For |
|---|---|
| [docs/product/focus.md](docs/product/focus.md) | **the current focus**: analysis, accuracy and signals; P&L is not the product line |
| [docs/product/goal.md](docs/product/goal.md) | what this is, who it's for, the loop, the non-goals |
| [docs/product/ux/](docs/product/ux/) | what the trader sees: [charter](docs/product/ux/charter.md), [surfaces](docs/product/ux/surfaces.md), [voice](docs/product/ux/voice.md) |
| [DESIGN.md](DESIGN.md) | the visual law: neutral-graphite surface ladder, three voices, sentence-case labels, hairlines, concentric radii, hit targets, GPU-only motion, anti-patterns |
| [docs/engineering/gates.md](docs/engineering/gates.md) | what proves a change, what each gate cannot see, and the definition of done (the five rules) |
| [docs/engineering/benchmarks.md](docs/engineering/benchmarks.md) | whether each learning/harness feature earns its place: metric and keep/cut line |
| [docs/engineering/conventions.md](docs/engineering/conventions.md) | code style and the canonical single-source modules |
| [docs/engineering/feature-map.md](docs/engineering/feature-map.md) | each feature, how to reach it, its testids: for driving the running app |
| [docs/plan/open-items.md](docs/plan/open-items.md) | what is open to build, with the evidence for each row |
| [docs/architecture/system-map.md](docs/architecture/system-map.md) | how the code implements the flow |

## What this is

August Trading is a **local-first trading work harness for one trader**: prep → scan → plan →
manage → journal → review → improve, around a single AI seat that reasons over the trader's notebook
and live market data through a bounded set of tools.

**The agent proposes. Deterministic code checks. The trader decides.** Today the app places no
trades, has no exchange account access and no API trading key. Real orders are allowed to be built
(owner ruling, 2026-12-25), and the trader approves each one. Full statement:
[docs/product/goal.md](docs/product/goal.md).

## Current focus (owner, 2026-10-29)

August is a **trading harness, not a P&L tracker**. It cannot place an order, so P&L, settlement and
win/loss displays are accounting, not the product line. Until execution exists, every enhancement
must improve one of three things:

1. **Market analysis** — structure, liquidity, derivatives, sessions, catalysts.
2. **Accuracy** — numbers and claims that are verifiable, grounded, or refused when thin.
3. **Signals** — a decision with direction, trigger, invalidation, targets and evidence.

Point the learning loop at **signals and price outcomes**, not only at logged trades. Do not make
P&L, settlement or the session guard a priority; real orders follow the 2026-12-25
owner ruling: the trader approves each one in the app, and no agent sends one. Full statement: [docs/product/focus.md](docs/product/focus.md).

## Commands

```bash
npm run dev                 # dev server on :3000 (127.0.0.1)
npm run build               # tsc --noEmit && vite build
npm run preview             # preview the production bundle
npm run typecheck           # tsc over the app + config TS (not scripts or the shipped .cjs)
npm run typecheck:scripts   # tsc over scripts/**/*.ts
npm run typecheck:cjs       # node --check on shared/*.cjs
npm run lint                # eslint with a warning ratchet (cap in package.json)
npm run lint:loose          # eslint without the cap, for a cleanup pass
npm run check:contracts     # the pure-logic contracts (node only, no suite)
npm run check:boundaries    # the import edges the layer table promises
npm run check:palette       # the monochrome chrome — zero forbidden hues, zero backdrop blur
npm run check:docs          # doc links + symbol citations + gate names
npm run boot-probe          # the production bundle boots, zero pageerrors
npm run render-probe        # rendered rows, inert controls, all six surfaces
npm run probe:fast          # boot-probe + render-probe, one Chromium, build only when dist/ is stale
npm run installer-smoke     # the packaged Tauri exe over WebView2 CDP (release gate; CI only)
npm run bench:learning      # recall hold + review lessons on/off on past data (needs AUGUST_EVAL_*; --dry-run without)
npm run bench:harness       # no key: recall record, shadow test, triggers, digest (--backup <file> for your own cases)
npm run bench:usage         # -- --backup <file>: what the trader used, against the keep/cut lines
npm run bench:skills        # skills name real tools; each description routes its cases (--model with AUGUST_EVAL_*)
npm run bench:agents        # any agent harness (claude/codex/gemini/desk) on frozen past moments, no lookahead (--dry-run without)
npm run august -- status    # the desk from a shell, through Agent access (status|tools|call|ask|read)
npm run control -- doctor   # drive the dev app from a shell, one JSON line per call (start|snapshot|click|type|press|wait-turn|stop)
npm run august:mcp          # the desk as an MCP stdio server for agent CLIs (Claude Code, Codex, …)
npm run verify:fast         # all read-only gates concurrently (tests, contracts, docs, boundaries, palette, typechecks, lint)
npm run tauri:dev           # Vite + the Tauri desktop window
npm run tauri:dev -- -- -- --background  # the same, started hidden in the tray
npm run tauri:build         # build:native + tauri build: the Windows NSIS installer (local check only)
npm run build:native        # cargo release build of august-cli + august-mcp (bundled as resources)
npm run check:native-clients # the native clients exist and answer (CI runs it on the packaged app)
npm run tauri:release       # REFUSES locally by design; releases run in CI
```

## The gate ladder, and what it misses

| Gate | Proves | Misses |
|---|---|---|
| `typecheck` | the TS/TSX program compiles | `shared/*.cjs`, `scripts/*.ts`, the Rust crates |
| `typecheck:scripts` | script TS compiles against real app types | runtime behaviour |
| `typecheck:cjs` | the shipped CommonJS (`shared/*.cjs`) parses | everything runtime |
| `lint` | zero errors, warnings under a binding ratchet | layout, rendered text, taste |
| `build` | a production bundle is produced | a prod-only boot failure |
| `check:contracts` | the pure-logic contracts hold | anything needing a DOM, a store or a network |
| `check:boundaries` | no runtime import crosses the layer table; type-only imports stay legal where named; zero eager import cycles; no file over 450 lines unless listed, and no listed file past its ceiling | a string-built require, an alias other than `@/`, or an edge the table does not name |
| `check:palette` | the chrome carries zero forbidden hue utilities (amber/cyan/pink/violet/teal/yellow/sky/orange), zero `backdrop-blur`/`backdrop-filter`, zero raw `bg-zinc-950`/`bg-zinc-900` surfaces, zero radii off the token ramp, and emerald/rose only as `runStatus` › `TONE` roles | a hue painted on the chart canvas, or a theme CSS variable the component scan does not read |
| `check:docs` | links resolve, symbol citations exist, AGENTS' gate names exist | whether the prose is true |
| `boot-probe` | the bundle starts and the first surface mounts | any interaction |
| `render-probe` | rendered rows, send order, reload persistence, six surfaces, no inert controls, focus rings | a layout that breaks at 800px; a wrong number inside a counted row |
| `installer-smoke` | the packaged exe launches and renders | anything after launch |
| `verify:fast` | every read-only gate above runs green, concurrently | nothing new — it is the batch, not a weaker gate |
| `probe:fast` | the startup chunk is inside its ratchet (`check:bundle`), and both probes pass with one shared Chromium against a fresh-or-explicitly-rebuilt `dist/` | the same coverage as boot-probe + render-probe; skips no check |

**`render-probe` is the only gate that sees a rendered row.** A component that returns clean and
renders nothing passes every other gate. Two rules it encodes: overlays mount outside `<main>`, and
a check whose measurement is identical across two states is measuring the wrong thing.

## Where things live

```
src/
  App.tsx, index.tsx, index.css   the app entry
  components/                     UI, one directory per domain (trade, journal, agents, learn,
                                  chat, settings, shared, shell, ui, dashboards, …)
  hooks/                          useAnalysisPipeline (the send path) + supporting hooks
  services/                       providers, analysis, learning, backtesting, trade, infrastructure
  constants/prompts/              all model-facing prompts; promptRegistry makes them editable
  schemas/                        zod boundary schemas for AI JSON
  types/                          the shared vocabulary
  utils/                          pure helpers (see the canonical modules list)
src-tauri/                        the Tauri desktop shell (commands, updater, bundle config)
crates/                           august-core (pure logic), august-runtime (store, provider wire,
                                  agent bridge, MCP host), august-cli (august-cli + august-mcp exes)
agentClient/                      the shipped agent signal skill (`skills/august-signal/SKILL.md`)
shared/providerAddress.cjs        which hosts and URLs may be called: renderer + Vite proxy (Rust port: august-core › policy)
shared/providerRequestPolicy.cjs  Gemini's thinking and the fixed request values (same Rust port)
shared/reasoningFields.cjs        where each gateway puts a model's reasoning
shared/claudeRequestPolicy.cjs    its Claude half: thinking, effort, temperature, prompt cache (same Rust port)
shared/anthropicMessages.cjs      chat history and tools ↔ Anthropic's shape (Rust port: august-core › anthropic_messages)
scripts/                          gates, probes, dev instruments
docs/                             the reading path and the plan (see docs/README.md)
```

`shared/` stays at the root on purpose: the Vite config's `require` and the renderer's bundle both load it.

## Traps

1. **No hardcoded providers or models.** Providers are configured at runtime, stored in
   Preferences, and every call goes through `GenericProviderService`.
2. **One source per concern.** Before implementing a status colour, an R:R, a model menu, a
   disclosure, a modal, a jump control, a prompt layer or a memory budget, check
   [conventions](docs/engineering/conventions.md). A second implementation is how the numbers drift.
3. **A label is a promise.** Nav labels name the function (Analyze, Journal, Agents, Learning);
   ids and testids stay stable when a label changes.
4. **Never raise a numeric ceiling to go green.** Lint cap, bundle ceiling, evidence floors: they
   ratchet down.
5. **Never swallow a notebook write.** Surface it through
   `getNotebookWriteFailure()`.
6. **A conversation keeps every turn.** Do not re-add a content cap to "fix" save latency.
7. **An AI row is claimed by identity (`Message.botId`), never by provider+model.**
8. **Cite docs by symbol:** `` `src/App.tsx` › `App` ``, never a line number.
9. **The shipped CommonJS is not type-checked.** Run `npm run typecheck:cjs` after editing
   `shared/*.cjs`, and `cargo check` after editing `src-tauri/` or `crates/`.
10. **A skill is a document, and there is one pen.** A skill is a folder
    (`skills/<slug>/SKILL.md` + `references/ templates/ scripts/ assets/`), written only through
    `writeSkillFile` (`services/learning/skills/writeSkill.ts`) — by the model's reachable `skill_manage` tool
    (action `patch`), which calls that pen, or by the trader's library. The older `skill_write` schema is a
    silently retired legacy alias and cannot be loaded; never direct the model to it. The redundancy scan
    runs on **creates and updates**: a write whose trigger
    or procedure overlaps another skill is REFUSED (containment, not Jaccard — a reworded subset is a
    copy), and the refusal names the skill to update or merge. Before a model write, the tool loop
    requires a `skill_index` from an EARLIER round (this turn's own or one already in the
    conversation) and a `skill_view` of every target it updates or merges, and an existing skill must
    come back with the version it read — review is enforced in code, not in a prompt. The library editor
    and the retired `skill_write` schema write support files (`files: [{path, content}]`, under the four roles); scripts are stored
    and never executed. Do not re-add a status, approval stamp, win/loss ledger, tentative channel
    or body cap to the file, and do not let a skill veto or size a trade — it is context.
11. **Writing a ref during render is deliberate here.** See
    [conventions](docs/engineering/conventions.md#two-idioms-that-look-like-mistakes) before
    "fixing" one.

## Git

Trunk-based on `main`. Branch as `type/short-slug`, commit as `type(scope): why`, one item per
commit, stage by explicit path, and never build a release locally. The full rules — branches,
staging, the merge protocol and the release path — are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Environment

No API keys are needed at build or runtime; providers are configured in-app (Settings → AI setup)
and encrypted at rest on desktop (DPAPI).
Optional: `AUGUSTTRADING_REPO=<checkout>` (desktop dev only) enables the model's `repo_read` /
`repo_edit` / `repo_apply` tools against that checkout; every path goes through
`src-tauri/src/repo_sandbox.rs` › `resolve_repo_path`, writes are checkpointed under
`.august-checkpoints/`, and `repo_apply` runs `npm run typecheck` (`build` + reload when self-hosted)
as a background job the model polls.
Optional: `AUGUSTTRADING_CLONE_URL=<git-url>` makes the INSTALLED app self-hosted: the first boot
with no checkout (or the model's argument-free `repo_setup`) clones it into `<appData>/harness-src`,
runs `npm ci` and `npm run build` in the background, records `<appData>/harness-state.json`, and
the window then serves that build. An **update** replaces the bundle, never the clone: a checkout
built for another version is not served (the bundled build is, and the clone is kept) until the
owner brings it to the new version and runs `repo_setup` again. The repo tools then work on the
clone. Map: system-map › G.11.
**Updates** are verified against the release public key compiled into the build
(`plugins.updater.pubkey` in `src-tauri/tauri.conf.json`; CI signs with `TAURI_SIGNING_PRIVATE_KEY`).
A build with no public key REFUSES to check for, download or install an update. There is no override.
**Agent access** (Settings → Data, desktop, off by default) lets an agent on this machine use the
desk: main listens on 127.0.0.1 behind a token written to `<userData>/agent-bridge.json`, and the
MCP server / CLI (native `crates/august-cli`: `august-mcp.exe` + `august-cli.exe`, copied to `<userData>/agent/`) read it. Register with
`claude mcp add august -- "<userData>/agent/august-mcp.exe"` (Settings shows the exact line;
`npm run august` / `npm run august:mcp` launch the native Rust binaries).
The trader picks the scope (read or full); no scope places an exchange order. An agent reads August's
settings with `settings_read` and, under full, changes them with `settings_update`; a limit on real
trades is a card the trader confirms, and keys, order approval and Agent access stay the trader's. Under full, an agent
also draws, arms watches, presents plans and looks at the live chart (`AGENT_CHART_TOOLS`, run by the
desk panel's sink), and asks any chat or bot, and its `emit_signal` / `present_trade` is HELD until its session ran
`trade_math` and a base rate (`agentEvidenceHold`). Every signal records its `harness` (`desk` or
`agent:<name>`), and `signal_track_record` shows each harness's graded record. Outside agents get
August's **signal procedure** — market packet → `swing_structure`/`sr_zones` → derivatives → a base
rate (`setup_replay`/`setup_base_rate`) → `trade_math` → `emit_signal`, or a refusal when the
evidence is thin — as the `signal_procedure` MCP prompt (which `analyze_symbol` follows), a short
form in the server `instructions`, and the skill `agentClient/skills/august-signal/SKILL.md`
(installed beside the client; Settings shows where Claude Code and Codex take it, and Antigravity's
`mcp_config.json` entry).
The native MCP server's prompt text is pinned to `tests/fixtures/mcpPrompts.golden.json`.
While Agent access is on, or a standing alert or background task is running, closing the window **hides it to the tray**
(Open August / Quit) so agents keep the desk and alerts keep coming; with neither, closing quits. `"August Trading.exe" --background` starts it
hidden in the tray (never under `AUGUST_SMOKE_TEST`). One August runs per Windows session: a second
launch hands its command line to the running one and exits — a plain launch brings the window back,
a `--background` one leaves it as it is; the release smoke skips the lock. **Start at login** is an
opt-in switch on the Agent access card (installed app only): a per-user Run value that starts August
`--background`. Map: system-map › G.10. Optional
`AUGUST_BRIDGE_URL` + `AUGUST_BRIDGE_TOKEN` or `AUGUST_BRIDGE_CONFIG` point a client elsewhere.
