# Changelog

All notable releases of August Trading. A release is a `v*` tag on `main`; CI builds and
verifies the installer from that tag (see `CONTRIBUTING.md` → Releases).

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
