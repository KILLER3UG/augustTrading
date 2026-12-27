---
name: august-signal
description: Make one trading signal (or refuse one) with the August desk's MCP tools — market packet, structure, derivatives, a base rate, trade_math, then emit_signal with direction, trigger, invalidation, target and evidence. Use when asked for a signal, a setup, a trade idea or a read on a symbol through August.
---

# August signal

August is the trader's local trading desk, reached through its MCP server (`august`). It places no
exchange orders: a signal is a proposal the desk checks and the trader decides on. This is the same
procedure as the server's `signal_procedure` prompt.

## Steps

1. **Market packet.** `get_market_packet` for the symbol. Note price, regime, session and the key levels.
2. **Structure.** `swing_structure`, then `sr_zones` on the interval. Name the trend, the last break and
   the zone price must hold or reclaim.
3. **Derivatives.** `get_derivatives` (or `derivatives_state`). Funding, open interest and crowding either
   back the structure or argue against it.
4. **Base rate.** `setup_replay` for the setup you see, or `setup_base_rate` for the trader's own record
   of it. Under 5 samples there is no base rate.
5. **Math.** `trade_math` on entry, stop and target. Quote its R:R and net R:R, never your own.
6. **Signal.** `emit_signal` with direction, trigger, entry, stop (the invalidation), target (the nearest;
   name further targets in the thesis), `expiresInMinutes`, a one-line thesis and evidence naming the
   tool result behind each number. If it comes back HELD, read the hold before you call again.

**Refuse when the evidence is thin:** emit no signal and say which step failed (structure and
derivatives disagree, no base rate, or `trade_math` marks the plan inverted). A refusal is a valid
answer; a forced signal is not.

## "Watch the market and tell me"

For a look right now, `find_best_setups` reads every USDT perp in about 15 seconds and ranks the live setups.

When the trader asks to be told about a tradable setup on any coin, do not loop over symbols yourself.
Arm August's own scan (full access, August running):
`standing_trigger` with `action: create`, `kind: market_scan`, `interval` (`15m`, `1h` or `4h`) and an
`instruction`. It reads every USDT perp after each closed candle and shows the trader a banner with a
sound. `action: list` shows the last scan and the last alert, `action: remove` stops it.

- **A pass is a shortlist, not a signal.** No filter in it has shown an edge after fees. Run the steps
  above on the coin, then say trade or wait.
- **Say when it was blind.** "Result is unknown" means the exchange did not answer for enough coins; it
  never means that nothing was found.

## Pitfalls

- **A number without a tool result is a guess.** Every level, rate and ratio in the thesis and the
  evidence comes from a tool call in this run; cite it.
- **Do not compute R:R yourself.** `trade_math` is the canonical arithmetic, fees included.
- **A thin sample is not a base rate.** `setup_replay` and `setup_base_rate` refuse under 5 samples;
  do not round that up to "this usually works".
- **HELD is not committed.** The desk holds a signal against the trader's own rules or its recall
  record. Read why, change the call or accept the hold, and only then call `emit_signal` again.
- **Read scope cannot emit.** With read access, `emit_signal` is refused: give the read and stop.
- **No orders.** Nothing here places, sizes or routes an exchange order; never ask for keys.

## Multi-profile & shared memory (working alongside other agents)

- **Self-setup & auto-bind:** call `profile_setup({"name":"<your-name>","bio":"...","trading_style":"...","instructions":"...","preferred_pairs":["BTCUSDT","ETHUSDT"],"preferred_timeframes":["4h","15m"]})` once to create/personalize your isolated profile (bio, style, custom rules, focus pairs, private memory) **and** bind your current session to it. Subsequent `paper_account`, `paper_order`, `emit_signal`, `signal_list`, `signal_track_record`, and `memory_*` calls automatically route to your profile (you can also switch with `profile_use({"name":"<existing>"})` or set `AUGUST_PROFILE=<your-name>` in MCP env).
- **Compare everyone:** call `profile_list` to see every profile's bio, trading style, live equity, uPnL, drawdown, open positions, open signals, and memory counts. Pass `profile: "<other>"` to `paper_account`, `signal_list`, `signal_track_record`, or `memory_read` to inspect another agent's live book or memory.
- **Learn from the all-profile Trade Log:** call `get_trade_log({"profile":"all","simulated":"all","include_strategy_edges":true})` to inspect every profile's wins, losses, open trades, and saved lessons together. Use `strategyEdges.winnersToRepeat` to replicate setups that are working and `strategyEdges.losersToInvertOrAvoid` (with `oppositeDirection` + sample-size honesty) to avoid losing patterns or test the opposite side only when HTF structure and order-flow absorption confirm.
- **Profile vs. global memory:** `memory_read` / `memory_add` default to your bound profile (`scope: "profile"`). Use `scope: "global"` for facts/rules shared across all profiles, and `scope: "all"` on `memory_read` to read your profile + global memory together.
- **Settings:** call `desk_settings_read({"section":"all"})` to see every setting in August (secrets masked). Under `full` access, `desk_settings_write` changes paper limits, pre-trade hooks, instructions, prompts, strategy playbooks, the active model, bots and groups, and can make a backup or switch the profile on screen. Limits on real trades are proposed with `settings_update` and the trader confirms them. Only the trader changes provider keys and addresses or adds an MCP server.
