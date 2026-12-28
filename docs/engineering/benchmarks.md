# Benchmarks: is each feature worth its place?

A gate ([gates.md](gates.md)) proves a change is correct. A benchmark measures whether a feature
**earns its place**: whether it makes the desk's calls, alerts or conversations better, or whether
the trader actually uses it. Every learning-loop and harness feature has a benchmark here, and
every benchmark has a **keep / enhance / cut line declared before any run**. A line moves only by
an owner ruling, never after looking at a result.

Four instruments, by what they need:

| Command | Needs | Measures |
|---|---|---|
| `npm run bench:learning` | a provider key (`AUGUST_EVAL_*`); `--dry-run` without | the model's calls with and without the recall hold and the review's lessons, on past data |
| `npm run bench:harness` | network (public market data); `--backup <file>` adds the owner's own case book | the recall record's information, the shadow test, standing triggers, the compaction digest |
| `npm run bench:usage -- --backup <file>` | an exported backup | what the trader actually used: taps, answered wakes, holds that changed a call |
| `npm run bench:agents` | per harness: a CLI login (`claude`, `codex`, `gemini`) or a provider key (`desk`, `AUGUST_EVAL_*`); `--dry-run` without | any agent harness's signals on frozen past moments, through a server that only knows the past |

All four write their full output to `.probe-artifacts/` (gitignored). The scoring, as-of tape and
bootstrap are shared from `scripts/ablation.cjs`. A confidence interval that straddles zero reads
"cannot tell yet: more data", never "no effect".

## The map

| Feature | Benchmark | Metric | Keep | Enhance | Cut |
|---|---|---|---|---|---|
| Recall hold | `bench:learning` R1 (R2 secondary) | net R per decision, recall − base, paired | CI above 0 | CI straddles 0 *and* `bench:usage` changes 5–20% | CI below 0 |
| Recall hold: does the record carry information? | `bench:harness` recall | Brier of the similar-case rate vs the base rate, on held cases | base − record CI above 0 | a holdout candidate beats the shipped one (O-154 trial below) | CI below 0: the record misleads |
| Recall hold in use | `bench:usage` | held commits that came back changed or not at all | ≥ 20% | 5–20% | < 5% over ≥ 10 holds |
| Review lessons (daily/weekly review) | `bench:learning` L1 | net R per decision, lessons − base, paired | CI above 0 | CI straddles 0 | CI below 0 |
| The whole loop | `bench:learning` F1 | full − base | CI above 0 | — | CI below 0 |
| Shadow-tested rules | `bench:harness` rules | net R per case with adopted skip rules applied − without | CI above 0 | under 3 adoptions: the test never decides | CI below 0: skips remove winners |
| Graded skips | `bench:usage` (case book) | graded skips in the window, and how many cost | feeds the record above; judged through it | 0 graded in 30 days: skips are not reaching the record | — |
| Standing triggers: mechanism | `bench:harness` triggers | wakes per trigger-day; crosses that whipsaw within 30 min; wakes the cooldown removes | ≤ 2/day and ≤ 50% whipsaw | over either line | — |
| Standing triggers in use | `bench:usage` | wakes the trader answered within 10 min | ≥ 30% | 10–30% | < 10% over ≥ 20 wakes |
| Background tasks | `bench:usage` | reports the trader answered within 10 min; cancel rate | ≥ 30% answered | 10–30%, or > 50% cancelled | < 10% over ≥ 10 reports |
| Before-commit trigger | `bench:usage` | held commits that came back changed or not at all | ≥ 20% | 5–20% | < 5% over ≥ 10 holds |
| Next-step strip | `bench:usage` | taps (reply + watch) / strips shown | ≥ 15% | 5–15% | < 5% over ≥ 30 shown |
| Compaction digest | `bench:harness` digest | decisions that survive compaction, digest on − off, where turns were dropped; its token cost | ≥ +25% for ≤ 10% of the ceiling | over the cost line | under +25% |
| The desk itself vs a fixed rule (O-08) | `bench:usage` (and Journal → Signals) | net R per filled call, desk − the SMA20-cross rule on the same tape, paired; 95% t-interval | CI above 0 (BEATS_RULE) | CI straddles 0 over ≥ 20 pairs: no edge over a rule shown yet | CI below 0: a rule with no model does better — an owner call on what the desk is for |
| Agent access (O-158) | `bench:usage` | active days an agent called the desk; share of requests refused | ≥ 4 active days in 30 and ≤ 50% refused | > 50% refused: the scope or catalogue does not fit the work | — (off by default; unused shows UNUSED) |
| An agent harness as a signal source (declared 2026-12-15, before any real run) | `bench:agents` | net R per decision, abstain and no-decision at 0, bootstrap 95% CI, over ≥ 40 graded moments | CI above 0 *and* ≤ 10% ungrounded levels | CI straddles 0, or it beats `desk` (paired CI above 0) without clearing 0 itself | CI below 0: it loses after costs, or > 25% ungrounded levels |
| Skills: grounding (declared 2026-12-16) | `bench:skills` | `tool` → `values.…` references and tool-shaped names not on the tool surface (tools, their parameters, MCP prompts) | 0 | — | any: the skill sends the model to nothing (the bench exits 1) |
| Skills: does the description get the skill chosen? (declared 2026-12-16, before any model run) | `bench:skills -- --model` | over `tests/fixtures/skillEvals.json`: hit rate on `should`; wrong-skill rate on `shouldNot` and false triggers on `none` | hit ≥ 80% and both ≤ 10% | between the lines: sharpen the descriptions that miss | hit < 50%: rewrite the descriptions |
| Synonym search (O-164, declared 2026-12-10 before any data) | `bench:usage` | `session_search` calls that returned a turn found ONLY through a synonym (`search.synonym_hit` / `search.query`) | ≥ 10% over ≥ 20 searches | 2–10%: the groups miss the words actually used | < 2%: the lexicon adds noise, not recall |

The usage lines live in code, `src/services/learning/usageReport.ts` › `usageReport`, so the doc,
the script and the tests (`tests/harnessBench.test.ts`) read one source. `NOT ENOUGH USE` and
`UNUSED` are verdicts too. A feature nobody set up in 60 days is a cut candidate, but that is an
owner call, not a line.

## How each one measures

**`bench:learning`** (`scripts/learning-benchmark.cjs`). A history window (30–60 days back)
builds the model's own graded record. One weekly review runs over it with the shipped packet,
prompt, parser and validator (`src/services/learning/deskReview/reviewPacket.ts` › `REVIEW_SYSTEM`;
`deskReview/applyReview.ts` › `applyReview`). An eval window (the last 30 days) runs four arms over the same samples:

- `base`: no learning.
- `recall`: base, held on a record of `RECALL_HOLD_MIN_CASES`+ similar cases and answered again.
- `lessons`: the prompt carries `deskKnowledgeBlock`.
- `full`: lessons plus the hold.

The record at each decision holds only cases resolved before it
(`src/services/learning/recallBenchmarkCore.ts` › `recordAsOf`). It costs about
history + 1 + 2 × eval + held calls: around 240 at the defaults.

**`bench:harness`** (`scripts/harness-benchmark.cjs`, pure half
`src/services/learning/harnessBenchCore.ts`). Every decision-making step in it is shipped code:
`caseSimilarity`, `gradeDeskRule`, `stepTrigger` and `compactMessages`. Only the inputs are
replayed.

- **recall** and **rules** run on two streams:
  - A *stand-in* stream: a momentum call every 4h per symbol, graded by the real resolver. It
    checks the mechanism and is **not evidence**.
  - The *owner's own case book* from `--backup`. This one is the evidence.
- **triggers** replay prior-day high/low crosses and standing session sweeps on the real 5m tape,
  four marks per bar.
- **digest** compacts synthetic 24- and 48-turn conversations to 35%, 15% and 8% of their size.
  It is judged only where compaction dropped turns.

**`bench:usage`** (`scripts/usage-benchmark.cjs`). It reads `feature_usage_v1:<user>` (local
counters: `src/services/learning/featureUsage.ts` › `recordUsage`, `noteWake`, `noteTraderTurn`)
and the learning stores out of an exported backup. The counters never leave the device except
inside the trader's own backup. Agent access is counted by
`src/services/learning/featureUsage.ts` › `noteAgentRequest` (a call, an ask, a landed write, a
refusal; a held commit is not a refusal). The fixed-rule comparison is
`src/services/signals/signalAccuracy.ts` › `compareToRule`; it pairs only resolutions that carry
the rule's net R, which the resolver records from 2026-12-04 on.

**`bench:agents`** (`scripts/agent-eval.cjs`, the server `scripts/eval-mcp.cjs`). It asks whether
an outside agent harness (Claude Code, Codex, Gemini CLI) or the desk's own model makes signals that
hold up, measured by price outcome, not P&L.

- **Moments.** The ablation's seeded grid: six symbols, a moment every 4h over the 30 days before
  the anchor, each with its 48h horizon already closed.
- **The server only knows the past.** Each harness gets one `eval-mcp` process per moment, started
  with the symbol and the as-of time T. Its tools (`eval_moment`, `get_tape`, `get_indicators`,
  `get_levels`, `trade_math`) read bars closed at or before T through
  `scripts/ablation.cjs` › `asOfCandles` and the same cores the desk's tools run. Any argument that
  names a later time, or a time it cannot read, is refused and logged. The harness ends the moment
  with `submit_signal` (direction, entry, stop, target, conviction 1-4, thesis) or `abstain`.
  `tests/agentEval.test.ts` drives the server over stdio against a fetcher that hands out post-T
  bars and proves none reaches a tool.
- **Grading.** The runner, not the server, loads the 48h after T and grades the bracket with the
  real resolver (`scripts/ablation.cjs` › `scoreDecision`, costs in R). A stated price counts as
  grounded within 0.15 ATR of a price the moment served or of the 48 closed 1h bars before T.
- **`desk`** answers one packet: the outputs of `eval_moment`, `get_tape` (48 × 1h),
  `get_indicators` and `get_levels`, produced by the same server code, with the same brief.
- **Isolation.** The server refuses the future; a harness's own tools are outside it. `claude`
  runs with its built-in tools off and the eval server as its only MCP server. `codex` keeps its
  shell. A model may also remember prices from its training: prefer an anchor after its cutoff.
  The artifact records each harness's isolation.
- **Errors are not decisions.** A CLI that crashed or timed out before deciding is an error row:
  excluded from the metric and counted. A harness that ran and never decided is a no-decision, at 0.

### Pre-declared: the agent-harness reading (declared 2026-12-15, before any real run)

**Primary metric:** net R per decision, with abstain and no-decision at 0, errors excluded, and its
bootstrap (10k) 95% CI (`scripts/agent-eval.cjs` › `PRIMARY_METRIC`). It is the ablation's
`avgNetRAll`: a harness cannot look better by abstaining on the setups it would lose, and abstaining
when every simple rule loses about −0.2R per fill after costs (O-163) is a real edge, which the
metric credits.

**Comparisons, and no others:**

- **A1 (per harness):** the primary metric against 0. This is the keep/cut line in the map above.
- **A2 (per CLI harness):** harness − `desk`, paired over the moments both decided (paired
  bootstrap, 10k). It says whether the harness adds anything over the desk's one-shot call on the
  same data, not whether either is profitable.

Reported beside them, never deciding: hit rate, Brier (conviction 1/2/3/4 → 0.25/0.5/0.7/0.85),
the ungrounded-level share, abstain rate, lookahead requests the server refused.

**The first real run:** `--samples 40 --seed 20261215 --anchor 2026-12-14T00:00:00Z`, harnesses
`claude` and `desk`, both on the same moments. Fewer than 40 graded moments for a harness reads
"cannot tell yet", whatever its CI. Any later sweep (another prompt, another model, more tools)
owes a holdout window that the first run's anchor does not touch.

**The regression gate:** `--baseline <file>` (an earlier `bench:agents` JSON) exits non-zero when
a harness's primary mean falls below the lower bound of the baseline's 95% CI for that harness, or
when more than 10% of its moments errored (`scripts/agent-eval.cjs` › `gateVerdicts`). A harness
the baseline lacks, or a baseline under 5 decisions, is reported as not gated.

## What no benchmark here covers

- **The memory layers** (MEMORY.md, the case book, the review's knowledge). The case book and the
  lessons are measured above. MEMORY.md holds workflow corrections and tool quirks: its value is
  the trader not repeating themselves, which no replay sees.
- **Rules going live inside `bench:learning`.** A shadow test needs 8+ forward cases per situation,
  more than an eval window holds. `bench:harness` rules measures the test itself.
- **Daily reviews.** `bench:learning` runs one weekly review; the daily cadence is not replayed.
- **Anything on a timeframe other than 1h.** Every benchmark decision is on closed 1h bars.

## First readings (2026-12-03)

These are not verdicts on the model. They come from the no-key benchmark and are recorded so later
runs have a baseline.

- **Digest** (synthetic).
  - *Before:* where turns were dropped, the digest kept **+9%** more decisions, against a +25%
    line. Its 16 lines went mostly to trader quotes and "You answered" acknowledgements, so only
    about 5 turns of decisions fit.
  - *Fixed the same day:* decision calls now get the lines first
    (`src/services/providers/shortenChat/droppedTurns.ts` › `selectDigestLines`), written as `key=value`
    (`compactCallArgs`).
  - *After:* **+32%** of decisions kept, at **9%** of the ceiling. Verdict: **KEEP** (O-155).
  - The cost is now the digest's own tokens. The old after-token difference went negative,
    because the digest-on run drops more groups to fit.
- **Triggers** (30 days, 6 symbols, prior-day high/low).
  - *First touch on the mark:* **2.31** wakes per trigger-day; **86%** wicked back through within
    30 min; 1h follow-through **0.09** ATR.
  - *Changed the same day:* the default now confirms on a closed 5m bar
    (`src/services/trade/triggerCore.ts` › `stepTrigger`); `touch` is opt-in.
  - *After:* **1.48** wakes per trigger-day (under the line) and follow-through **0.19** ATR, about
    double. But **79%** still wick back through, and 60% even *close* back through.
  - Verdict: still **ENHANCE** on whipsaw. Prior-day levels get retested, and the line was not
    moved after the run (O-156). The cooldown earns its place: it removes 41% of first-touch
    wakes and 11% of close-confirmed ones.
- **Recall record** (stand-in stream, 30 days): it fires on **97%** of cases. The similar-case
  rate predicts *worse* than the base rate (Brier 0.237 vs 0.231, CI below 0). For a momentum
  stand-in the situation key carries no edge, and a 30-case window adds noise. The real question
  is the owner's own case book: `--backup`. See O-154.
- **Shadow test** (stand-in stream, 90 days): 13 of 16 proposals were adopted. The cases the
  adopted skips covered hit **39%** but made **+0.03R** on average, because a 2R target breaks
  even at 33%. Adoption on a fixed hit rate can switch off a profitable situation. The net effect
  CI straddles zero, so the verdict is **cannot tell yet**, with a design flag: see O-157.
  - *Fixed 2026-12-04:* adoption is judged on mean R (a 95% t-bound) when cases carry an R,
    with the hit rate as the fallback (`src/services/learning/deskReview/gradeDeskRules.ts` › `meanRBounds`).
  - *After, same stream:* 20 proposals, 11 adopted, 8 retired. The cases adopted skips covered
    made **−0.153R** (hit 33%). With rules − without = **+0.042R per case, CI [0.013, 0.071]**.
    Verdict: **KEEP** on the stand-in; the owner's case book is still the real test (O-157).

## Holdout trial: when the recall hold fires (declared 2026-12-04, before any run)

O-154: coin weight alone (3) meets the similarity floor (3), so the hold fires on almost every
call, and on the stand-in stream the similar-case rate predicted slightly *worse* than the plain
base rate. A stricter rule is chosen on one window and judged on another.

**Candidates** (all replayed through `src/services/learning/harnessBenchCore.ts` › `recallSignal`,
the shipped similarity and the shipped 3-case minimum):

- `floor3`: the current rule. Same coin and direction is enough.
- `floor5`: the coin plus a structural match (regime or playbook), or any other pair worth 5.
- `floor3+differs`: `floor3`, but the hold fires only when the 95% Wilson interval of the similar
  cases' hit rate excludes the direction's base rate
  (`src/services/learning/caseBook/similarCases.ts` › `recordDiffersFromBase`). A record that agrees with the
  base rate is not news.
- `floor5+differs`: both.

**Stream:** the stand-in stream (6 symbols, a momentum call every 4h, the real resolver).

**Selection window:** the 60 days ending `2026-10-05T00:00Z`. A candidate qualifies if it:

- holds on at least 20 cases (fewer says nothing);
- holds on at most 50% of graded cases;
- does not mislead: the base − record Brier CI upper bound is at or above 0.

Among qualifiers, pick the highest mean base − record. Ties go to fewer holds. If none
qualifies, `floor3` stays.

**Confirmation window:** the 60 days ending `2026-12-04T00:00Z`. It shares no decision with the
selection window.

**Ship rule:** the pick replaces `floor3` only if it qualifies again on the confirmation window.
Whether its CI clears 0 (the record *predicts*) is reported as is, not used to decide.

**Selection result (run 2026-12-04):** no candidate qualified. All four mislead (CI below 0);
`floor3+differs` and `floor5+differs` mislead most, because a record that strays from the base
rate on this stream tends to revert. `floor3` stays.

| Candidate | Holds | Brier record vs base | base − record (95% CI) |
|---|---|---|---|
| `floor3` | 2056/2094 (98%) | 0.237 vs 0.231 | −0.0054 [−0.0097, −0.0012] |
| `floor5` | 1973/2094 (94%) | 0.240 vs 0.230 | −0.0098 [−0.0147, −0.0048] |
| `floor3+differs` | 240/2094 (11%) | 0.255 vs 0.220 | −0.0350 [−0.0580, −0.0115] |
| `floor5+differs` | 220/2094 (11%) | 0.287 vs 0.232 | −0.0551 [−0.0823, −0.0278] |

**Addendum, declared after the selection run and before the confirmation run.** One more
candidate, judged on the confirmation window alone because nothing is picked:

- `floor3+shrunk`: `floor3`, but the record's rate is shrunk toward the direction's base rate
  with a prior of 10 cases, `(k + 10·base) / (n + 10)`. The prior is the one
  `ModelPerformanceService` › `shrunkWinRate` already uses; it was not tuned.
- **Ship rule:** if it does not mislead on the confirmation window (CI upper bound at or above 0),
  the recall block shows the shrunk rate beside the raw count. It does not change when the hold
  fires.

**Confirmation result (run 2026-12-04, 60 days to 12-04).**

| Candidate | Holds | Brier record vs base | base − record (95% CI) |
|---|---|---|---|
| `floor3` (shipped) | 2059/2094 (98%) | 0.226 vs 0.219 | −0.0073 [−0.0112, −0.0035] |
| `floor5` | 1975/2094 (94%) | 0.225 vs 0.220 | −0.0058 [−0.0104, −0.0011] |
| `floor3+differs` | 163/2094 (8%) | 0.244 vs 0.195 | −0.0484 [−0.0764, −0.0202] |
| `floor5+differs` | 190/2094 (9%) | 0.248 vs 0.211 | −0.0372 [−0.0663, −0.0081] |
| `floor3+shrunk` | 2059/2094 (98%) | 0.223 vs 0.219 | −0.0048 [−0.0078, −0.0019] |

- Nothing shipped on the firing rule: no selection pick, and `floor3+shrunk` misleads too (less).
- On the stand-in stream the situation key carries no edge under any rule tried. That settles
  the MECHANISM question only. Whether the owner's own record predicts is still open:
  `bench:harness --backup <file>` runs all five candidates on it.
- What did ship is grounding, not prediction: the recall block now states the direction's base
  rate beside the record and says when the record sits within its own noise of it
  (`src/services/learning/caseBook/recallHold.ts` › `recallBlock`). The seat can
  no longer read 12 of 30 as a finding when the base rate is 45%.

## Holdout trial: the price-cross acceptance rule (declared 2026-12-04, before any run)

O-156 left the default close-confirmed cross at 79% whipsaw, over the 50% line. Any stricter rule
is chosen on one window and judged on another, so the window that judges it never shaped it.

**Candidates** (all replayed through `stepTrigger`):

- `close`: one closed 5m bar beyond the level. This is the current default.
- `close2`: two consecutive closed 5m bars beyond the level.
- `close15m`: one closed 15m bar beyond the level.

**Selection window:** the 30 days ending `2026-11-04T00:00Z`. On it, pick the candidate with the
lowest whipsaw among those with ≤ 2 wakes per trigger-day and a 1h follow-through CI lower bound
above 0. Ties go to fewer wakes.

**Confirmation window:** the 30 days ending `2026-12-04T00:00Z`. It shares no bar with the
selection window.

**Ship rule:** the pick becomes the default only if, on the confirmation window, it:

- has lower whipsaw than `close`;
- keeps ≤ 2 wakes per trigger-day;
- keeps the 1h follow-through CI lower bound above 0.

Whether it clears the 50% line is reported as is, not used to decide. If the pick fails the ship
rule, `close` stays and the result is recorded.

Same symbols, same prior-day high/low levels and the same whipsaw definition as every earlier
reading.

**Result (run 2026-12-04).**

| Rule | Selection window (to 11-04): wakes/day · whipsaw · 1h follow-through | Confirmation window (to 12-04): wakes/day · whipsaw · 1h follow-through |
|---|---|---|
| `close` | 1.63 · 75% · 0.20 ATR | 1.45 · 79% · 0.23 ATR |
| `close2` | 1.14 · **61%** · 0.34 ATR | 1.01 · **61%** · 0.42 ATR (CI 0.29–0.56) |
| `close15m` | 1.21 · 65% · 0.33 ATR | 1.08 · 61% · 0.40 ATR |
| `touch`, for reference | 2.34 · 84% · 0.11 ATR | 2.24 · 86% · 0.11 ATR |

- The selection rule picked **`close2`**.
- On the confirmation window it passed all three ship tests: whipsaw 61% vs 79%, 1.01 wakes per
  trigger-day, and a follow-through CI lower bound of 0.29.
- It is now the default (`src/services/trade/triggerCore.ts` › `DEFAULT_CROSS_CONFIRM`). `close`
  and `touch` stay opt-in. `close15m` was not shipped and its code was removed.
- 61% is still over the 50% line, so the trigger verdict stays **ENHANCE**: prior-day levels get
  retested even after two closes. The line was not moved.
- Side effect: under `close2` the 30-minute cooldown removes only about 1% of wakes. It stays,
  because under `touch` it removes 56%.

## Trial: an opt-in break-and-retest cross (declared 2026-12-04, before any run)

O-156 is still over the whipsaw line under `close2`. Two levers were left to the owner, and the
owner delegated both on 2026-12-04 ("implement those"):

- **Ruling:** a retest after a level alert is expected. The `close2` wake now says so, so the seat
  does not read a retest as a failed break. This does not move the 50% line.
- **Candidate `retest`, opt-in only.** It does not become the default whatever it scores: a
  default that waits for a retest would never wake on a break that does not come back, and that
  changes what "alert me when X crosses" promises.

**How `retest` fires** (`src/services/trade/triggerCore.ts` › `stepTrigger`, on closed 5m bars):

1. A `close2` break to the trigger's side arms it and does not wake.
2. A close within 0.2% of the level, or a close back through it, counts as the retest.
3. After the retest, the next close beyond the level by more than 0.2% wakes the desk.
4. The break is dropped if `close2` flips back, or if 4 hours pass without the wake.

The 0.2% band and the 4-hour window are fixed here and are not tuned.

**Window:** the 30 days ending `2026-12-04T00:00Z`, the same levels and the same whipsaw
definition as the trial above. Nothing is picked, so no selection window is needed.

**Ship rule:** `retest` ships as an opt-in confirm only if, on that window, it:

- has lower whipsaw than `close2`;
- keeps a 1h follow-through CI lower bound above 0;
- still wakes at least 0.2 times per trigger-day.

Otherwise its code is removed and the result is recorded.

**Result (run 2026-12-04, 30 days to 12-04, 348 trigger-days).**

| Rule | Wakes/day | Whipsaw within 30 min | Closed back through (diagnostic) | 1h follow-through |
|---|---|---|---|---|
| `close2` (default) | 1.01 | 61% | 47% | 0.43 ATR (CI 0.30–0.56) |
| `retest` | 0.45 | **44%** | 31% | **0.47 ATR (CI 0.33–0.64)** |

- `retest` passed all three ship tests. It ships as an opt-in confirm (`watch_price` / standing
  trigger `confirm: 'retest'`); the default stays `close2`, as declared.
- It is the first cross rule under the 50% whipsaw line. The trigger verdict still judges the
  default, so it stays **ENHANCE**, and the line was not moved.
- What `retest` gives up: it never wakes on a break that does not come back (0.45 vs 1.01
  wakes per trigger-day).

## Check: is a session sweep a reversal signal? (declared 2026-12-04)

The retest run's window (30 days to 12-04) also replayed standing session sweeps: 702 wakes, 81%
reclaimed the level within 1h, but the 4h move in the REVERSAL direction was **−0.145 ATR, CI
[−0.274, −0.019]**. The common reading "a sweep, then a reversal" did not hold on that window.

**Declared before running the other window:** the 30 days ending `2026-11-04T00:00Z` shares no
bar with it. If the 4h reversal-move CI lower bound is at or below 0 there too, the
`session_sweep` wake tells the seat that a sweep alone has shown no reversal edge on the replay, so
it needs its own evidence (a reclaim close, structure) before calling a reversal. If that window
shows an edge (CI above 0), nothing ships and both readings are recorded.

**Result (run 2026-12-04):** 30 days to 11-04: 699 wakes, 82% reclaimed within 1h, 4h reversal
move **−0.263 ATR, CI [−0.391, −0.136]**. Both windows show no reversal edge (both are below 0:
the move continued). The wake text shipped (`src/services/trade/triggerCore.ts` ›
`stepTrigger`, `session_sweep`).

The same run replicated the `retest` trial on this earlier window: whipsaw **36%** vs 61% for
`close2`, 1h follow-through 0.59 ATR (CI 0.43–0.75), 0.49 wakes per trigger-day.

## Trial: retest and sweep as graded rule lanes (declared 2026-12-04, before any run)

The trigger trials measured wakes, whipsaw and follow-through. They did not grade an **entry**.
The signal ledger already grades one fixed rule beside every resolution: the SMA20 cross long
(`src/services/signals/baselineLane.ts` › `momentumBaselineFor`). This trial asks whether the two
trigger findings, written as fixed entries, earn a place beside it as graded lanes.

**The two candidate lanes.** Both are long-only like the baseline, both trade the baseline's
bracket (stop −1%, target +2%, 4 hours, entry at the signal bar's close), and both are resolved by
the ledger's own resolver, costs included (`src/services/signals/candidateLanes.ts`):

- **`retest`:** the level is the highest high of the 48 bars (4h) before a break. Two closes above
  it arm the lane. A later bar trading within 0.2% of the level is the retest. The next close more
  than 0.2% above the level enters long. Two closes back below the level, or 4 hours without the
  entry, drop the break. These are the trigger's own numbers, not tuned here.
- **`sweep`:** the high of the last completed Asia, London or New York session (the trigger's own
  session hours). The first 5m bar after that session whose high trades above it enters long at its
  close: continuation, the side both sweep windows pointed to.

**Windows:** the 30 days ending `2026-12-04T00:00Z` and the 30 days ending `2026-11-04T00:00Z`, on
the benchmark's symbols. They share no bar.

**Line:** a lane rides the ledger only if, on **both** windows, it:

- has at least 30 fills;
- has a mean net R per fill whose bootstrap 95% CI lower bound is above 0;
- has a mean net R above the SMA20 baseline's mean on the same window.

Otherwise it does not ride the ledger. Its pure code stays in `candidateLanes.ts` so the same run
can be repeated as data grows (`npm run bench:harness -- --only lanes`), and the readings are
recorded here.

**Result (run 2026-12-04, six symbols, `npm run bench:harness -- --only lanes --days 30 --anchor …`).**

| Window | Lane | Fills | Hit | Net R per fill (95% CI) | Line |
|---|---|---|---|---|---|
| 30d to 12-04 | SMA20 baseline | 3,286 | 9% | −0.205 (−0.238 to −0.173) | — |
| | `retest` | 180 | 9% | −0.252 (−0.392 to −0.110) | fails |
| | `sweep` | 266 | 10% | −0.261 (−0.377 to −0.141) | fails |
| 30d to 11-04 | SMA20 baseline | 3,365 | 4% | −0.197 (−0.223 to −0.171) | — |
| | `retest` | 277 | 2% | −0.248 (−0.337 to −0.158) | fails |
| | `sweep` | 305 | 7% | −0.151 (−0.247 to −0.056) | fails |

- Neither lane rides the ledger. Both have enough fills, but no CI is above 0 on either window, and
  only `sweep` on the 11-04 window beat the baseline's mean.
- What this says: the trigger findings are **alert** findings. `retest` wakes with less whipsaw
  and `sweep` is followed by continuation, but neither is a profitable entry on its own under a
  fixed −1%/+2%/4h bracket after costs. They stay as trigger behaviour and wake text, not as signals.
- What it does not say: the bracket is the baseline's, chosen so that only the entry timing
  differs. A volatility-scaled bracket was not tested. Testing one now would be a new trial with its
  own line declared before the run, not a retune of this one.

## Check: does any filter make a scan setup worth taking? (2026-12-24, before the market watch)

Run once over the 100 most traded USDT perps, 1000 candles each, older half against newer half, stop
1.5 ATR, target 2R, after fees. It was exploratory: several filters were tried on the same data.

| Candles | Triggers | Any trigger, older half | Any trigger, newer half |
|---|---|---|---|
| 1h | 7,760 | -0.102R | -0.090R |
| 15m | 6,340 | -0.319R | -0.078R |

No filter was reliably positive in both halves: the coin's own past result, the EMA200 trend, a
screener score of 5, 8 or 10 and more, their combinations, or any single setup.
`absorption_reversal` is not in these numbers: a bug kept it from ever triggering until later that day.

**So the market watch is a shortlist, not a signal.** Its alert says "a setup to read, not a proven
trade", shows the coin's own small record, and the read decides. `MAX_COST_R`, `MIN_NET_R` and the
default score are judgment, not tuned, and have no measured edge. On four days of 1h candles the defaults
would have alerted about 13 times a day, and each alert can cost one model turn.
