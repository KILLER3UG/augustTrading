# Handoff — signal trust: plan expiry (O-26) and risk defaults (O-23/O-24)

Branch: `fix/signal-trust-expiry-sizing` (off `main` @ `f5f6fdd2`). **Not pushed.**
Date: 2026-12-12.

**Merged locally into `main`** (fast-forward `f5f6fdd2..843c534e`, at the owner's request; not
pushed). `main` had not moved, so the merged tree is the branch tip. `npm run verify:fast` on `main`
after the merge: **9/9 gates pass**. The two timing tests below happened to pass this run; they are
load-sensitive, not fixed. Only this branch was merged: no other agent's branch was merged here.

| Commit | What |
|---|---|
| `14afe685` | fix(autopilot): default entry window → ENTRY_NOT_HIT is written (O-26) |
| `9d3cf935` | feat(risk): size tickets from a fixed risk amount (O-23) |
| `a1eda84a` | test(signals): `tests/signalTrustExpirySizing.test.ts` (8 tests) |
| `4501573e` | docs(plan): O-23/O-24 marked fixed, O-26 autopilot half recorded |

## What I found before changing anything

The open-items rows were partly stale:

- **O-26**: the *plan-watch* half shipped on 2026-12-04 (`levelWatchService` expires a presented plan
  and records a no-fill in `trade_plan_fills_v1`). The **journal** half did not:
  `OutcomeAutopilotService` writes ENTRY_NOT_HIT only when `analysis.validityDurationMinutes` is set,
  and nothing sets it. So an untouched setup was silently dropped after the 7-day watch cap, never
  recorded.
- **O-24** was already fixed in code: `defaultLeverage()` reads the setting (default 10×, clamped
  1–125, Settings → Harness). `LEGACY_LEVERAGE = 100` is used only for historical rows. The doc row
  still said OPEN.
- **O-23**: `computeContractSize` already sizes the proposal card and journal rows, but its only
  budget was a risk % of equity. Equity defaults to 0 and sizing fails closed, so **a trader who never
  entered equity never saw a quantity**.

## What changed

### O-26: untriggered setups now resolve as ENTRY_NOT_HIT

- `src/services/trade/tradePlanLevels.ts` › `entryWindowEndsAt(createdAt, validityDurationMinutes?, interval?)`
  computes when the entry window closes. It uses the model's stated window if there is one, else
  `planValidityMs` (24 bars of the timeframe, 2 h–7 d, 24 h when the timeframe is unknown). That is the
  same rule the plan watch and the card already quote: one source.
- `OutcomeAutopilotService` › `isEntryWindowClosed` reads it **only in the `ENTRY_NOT_TRIGGERED`
  branch**. The `STILL_OPEN` (filled) branch and the dead-data drop still use `isExpired`, the explicit
  window only. A setup whose entry fired is a position, and the default window never cuts off its
  TP/SL tracking.

### O-23: fixed risk amount

- New setting `riskAmountUsd` in `src/utils/harnessSettings.ts`: default 0 (not set), clamped to
  $100,000, negative or non-finite → 0.
- `src/utils/ticketSize.ts` › `computeContractSize(…, extraAdjustments, riskAmountUsd)`:
  - set → it **is** the budget (replaces risk %), scaled by the ticket fraction (half/none still
    apply; a veto is never sized up);
  - no equity → it still sizes: `qty = risk / (entry × stopDistance)`, and the trail names the margin
    needed at the leverage;
  - equity known → the existing leverage cap still clamps;
  - neither equity nor amount → fails closed with `EQUITY_NOT_SET`, as before.
- `hasSizingBasis(ticket)` is the one "was this sized" test. It replaces four `equityUsd > 0` checks
  in `TradeProposalCard` and `useTradeLogging` that would have hidden a fixed-amount size.
- `ContractSize.riskAmountUsd` records which budget was used.
- Settings → Harness has a new input, **"Risk amount per ticket (USD)"** (`data-testid="harness-risk-amount"`).

## How to use it

1. Settings → Harness → *Risk amount per ticket (USD)*: enter e.g. `50`. Leave it empty to keep using
   *Risk per ticket (%)* of *Account equity*.
2. Set *Default leverage (×)* there too (default 10).
3. A presented plan's card now shows **Size** (e.g. `25.000 BTC · $50 risk`) even without equity.
   With equity set, the leverage cap may clamp it, and the trail says so.
4. A logged PENDING setup that never touches its entry resolves as **ENTRY_NOT_HIT** once its window
   closes (24 h by default). It is then confirmed through the usual autopilot path, which respects the
   `outcomeSettlement` mode (shadow/confirm/automatic).

## Verification

- `npx tsx --test tests/signalTrustExpirySizing.test.ts`: 8/8 pass.
- `npm run verify:fast`: 8/9 gates pass (typecheck, typecheck:scripts, typecheck:electron, lint,
  check:contracts, check:boundaries, check:palette, check:docs). `test:fast` fails on two **timing**
  assertions, neither caused by this branch:
  - `tests/wave2PowerLayer.test.ts`, *setup_replay … <250ms budget* (377.8 ms here). Known failure
    under **Node 24** (this machine runs v24.18.0; the repo pins 22.23.3). Left alone as instructed;
    the budget was not raised.
  - `tests/pass4ModelContext.test.ts`, *a large unchanged transcript returns the cached result on the
    fast path* (53 ms). A load flake while nine gates run concurrently: it passes alone, on this branch
    and with the changes stashed.
- **Not run:** `boot-probe` / `render-probe` (the only gates that see a rendered row) and
  `installer-smoke`. Run `npm run probe:fast` before merging: the Settings input and the card's Size
  cell are UI changes.

## Known issues

- **The default window is 24 h for autopilot setups.** `TradeAnalysis` carries no chart timeframe, so
  `entryWindowEndsAt` is called without an interval. A 15m scalp waits 24 h, not 6 h, to become
  ENTRY_NOT_HIT. Fix: stamp the chart interval on the analysis (or the registration) and pass it.
- **The plan watch also arms with no interval.** `levelWatchService` calls `planValidityMs()` bare at
  arm, while `TradeView` passes the interval. The two paths can quote different deadlines for the same
  plan.
- **Two sizing budgets.** The `present_trade` receipt the model reads
  (`tradeMathCore` › `computeTradeMath`) sizes against the **paper** account's equity and risk %, not
  the trader's settings and not `riskAmountUsd`. The card prefers that `proposal.math` when present.
  So the model's "risk $X → qty Y" and the card's suggested size can differ. This is deliberate for
  now (paper is its own account), but it is a second implementation of "risk ÷ stop distance".
- `riskAmountUsd` is not applied to paper tickets on the card (`paperTicket ? 0 : …`).
- The autopilot's ENTRY_NOT_HIT is still subject to `outcomeSettlement`. In the default `shadow` mode
  it is shown, not recorded, so the journal denominator only fills in once the trader leaves shadow.
- Signal accuracy (`summariseSignals`/`scoreSignals`) reports `never_triggered` **beside** the hit rate,
  not in it. That is unchanged and by design: an unfilled call took no risk.

## Next steps

1. **Learning-loop calibration (O-154, O-157).** O-154: the recall hold fires on ~99% of cases and its
   record predicts no better than the base rate (Brier 0.240 vs 0.237). The firing rule is unchanged,
   and it is still open on evidence: run `npm run bench:harness -- --backup <file>` on the owner's case
   book and `bench:learning` R1. O-157 is fixed on the stand-in stream (+0.042R/case, CI above 0) but is
   still to be confirmed on the owner's case book with `--backup`. Now that ENTRY_NOT_HIT is written,
   point calibration at **fill rate vs outcome**, so the loop learns which setups never trigger and not
   only which ones win.
2. **One stop-bracket source.** Entry/stop/target arithmetic (risk ÷ stop distance, R, liquidation) is
   computed in `utils/ticketSize` (card and journal), `services/market/tradeMathCore` (model receipt,
   paper budget), `services/signals/signalResolver` (signal grading) and
   `services/backtesting/outcomeEngine` (journal settlement). Collapse the sizing into one function
   that takes an explicit budget (`{ kind: 'percent', equity, pct } | { kind: 'fixed', usd }`), and
   have `computeTradeMath` call it. That also closes the "two sizing budgets" issue above.
3. **Connecting Quant read-only.** Nothing in the repo defines "Quant". The nearest match is the
   "Waves A–C quant math" row in `docs/PARITY.md` (`auctionCore`, `derivativesCore`,
   `MarketDataService`). If it is an external service, wire it as a read-only, `marketRead` desk tool:
   no keys, no order paths. Confirm with the owner what it is first. The `Agentic-Trading` folder was
   not touched.
