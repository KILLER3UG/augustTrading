# Gates

Every claim about a change is supposed to be checkable. This file says what each gate proves, what
it cannot see, and which gate a given change needs.

The command is the source of truth for any number it prints (a warning cap, a bundle ceiling, an
assertion count). Do not copy those numbers into prose — name the file that owns them.

## The ladder

| Gate | Command | Proves | Cannot see |
|---|---|---|---|
| Renderer types | `npm run typecheck` | the TS/TSX program compiles | `shared/*.cjs`, `scripts/*.ts` and the Rust crates — different programs |
| Script types | `npm run typecheck:scripts` | `scripts/**/*.ts` compiles against the app's real types | runtime behaviour |
| Shipped CommonJS parses | `npm run typecheck:cjs` | `shared/*.cjs` is syntactically valid | anything runtime |
| Rust | `cargo test --workspace` | the desktop shell and crates compile; the store, provider wire, SSE parser, agent bridge and MCP host tests pass | the WebView boot — only the packaged smoke covers launch |
| Lint | `npm run lint` | zero errors, warnings under a ratchet that binds | taste, layout, rendered text |
| Build | `npm run build` | `tsc --noEmit` + a production Vite bundle | a prod-only runtime boot failure — that is boot-probe |
| Bundle ratchet | `npm run check:bundle` | the largest `dist/assets/index-*.js` sits under the entry-chunk ceiling, and not more than 10% under it (so the ratchet keeps binding) | a heavy module parked in a lazy chunk that is still preloaded; needs a fresh `dist/`, so it runs after `npm run build`, never inside `verify:fast` |
| Contracts | `npm run check:contracts` | the pure-logic contracts (R:R math, retry classification, harness marks, notebook pressure, tool-pair compaction, AI-boundary coercion, the skill document and its duplicate scan, index budget, policy tables, desk tool budget) | anything that needs a DOM, a store or a network |
| Boundaries | `npm run check:boundaries` | no runtime edge crosses the layer table: types/schemas stay vocabulary, services and hooks take component types only, and `shared/`/`agentClient/` never import `src/`; no two modules import each other eagerly (zero import cycles; type-only and dynamic `import()` edges do not count); a file-size ratchet: a new file stays at or under 450 lines, and a file in `scripts/file-size-ceilings.json` may shrink but never grow past its ceiling (an entry is refused once its file is under the cap or 10% under its ceiling) | a string-built `require`, an alias other than `@/` (`scripts/repo-scan.cjs` › `PATH_ALIASES`), or a boundary the table does not name |
| Palette | `npm run check:palette` | the component chrome carries zero forbidden hue utilities (amber/cyan/pink/violet/teal/yellow/sky/orange) zero backdrop blur (`backdrop-blur-*`, `backdrop-filter`) and zero raw `bg-zinc-950`/`bg-zinc-900` surfaces (use `bg-surface-page`/`bg-surface-panel`) zero radii off the `--radius-*` + `lg`/`xl` ramp, and zero raw emerald/rose utilities (they go through `src/utils/runStatus.ts` › `TONE`), ratcheted at 0 (`src/App.tsx` carries a shrinking ceiling while Track 1 splits it) | a hue painted on the chart canvas in hex, or a theme CSS variable in `index.css` the component scan does not read |
| Docs | `npm run check:docs` | every local link resolves, every `path` › `symbol` citation names a symbol that exists, and every gate named in `AGENTS.md` exists | whether the prose is *true* — only that its references are real |
| Boot | `npm run boot-probe` | the production bundle starts, the Analyze surface and the chart dock mount, zero pageerrors | whether any interaction does anything |
| Render | `npm run render-probe` | rendered row counts per conversation, send order, reload persistence, the three workspace routes and the Settings sections, no inert control on Skills/Memory/Learning/Journal, Settings → Data backup/export/import, computed focus indicator | a layout that only breaks at 800px; a wrong number inside a row it counted |
| Installer smoke | `npm run installer-smoke` | the **packaged Tauri exe** launches, its bridge answers, and the Analyze surface renders (WebView2 over CDP) | anything after launch; Windows CI only (it skips locally) |
| Signature | `npm run verify:signature` | the installer is signed (or the unsigned release variable is deliberately set) | — |
| Update manifest | `scripts/make-update-manifest.cjs` | `latest.json` carries the installer's release-key signature and names the staged asset; refuses an unsigned bundle | whether the public key in the build matches the CI secret — a mismatch shows only when an install checks |

`probe:chip`, `probe:census`, `probe:surfaces` and `ui-inspect` are dev instruments,
not gates. `replay:plans` is a read-only drift harness.

## What has no gate

- **A backup/restore round-trip.** Exercise export → wipe → import by hand after touching
  `src/services/infrastructure/export/`.
- **The packaged shell's behaviour after launch.** `installer-smoke` proves it starts; nothing
  proves an IPC handler behaves. Keep IPC changes small and frame-checked.
- **Native/Capacitor.** No gate runs on a device.
- **The printable trade report.** It opens; whether it prints correctly is a hand check.
- **Prompt content.** The contracts pin pure functions; nothing asserts what a model is actually
  sent. Prompt changes need a read of the composed string.
- **Whether a feature earns its place.** A gate proves a change is correct, not that the learning
  loop makes calls better or that the trader uses a harness feature. Those are measurements:
  `npm run bench:learning` (needs a provider key), `npm run bench:harness` (no key) and
  `npm run bench:usage -- --backup <file>`. Each feature, its metric and its pre-declared
  keep / enhance / cut line are in [benchmarks.md](benchmarks.md).

## CI and release

**One gate definition:** `.github/actions/verify/action.yml`, split into parts that do not depend on
each other. `.github/workflows/verify.yml` runs every part in its own job at the same time, and both
callers use it. A part or a render lane that no job runs would be skipped and green, so
`tests/verifyParts.test.ts` fails on one.

- **CI** (`.github/workflows/ci.yml`) — every push to `main` and every PR, on ubuntu.
- **Release** (`.github/workflows/release.yml`) — a `v*` tag, on `windows-latest`. `verify` runs the
  SAME parts while `package` builds the Tauri installer (refusing without the updater signing key),
  checks the bundled native clients, runs `installer-smoke` on the packaged exe, verifies the
  Authenticode signature and writes the signed `latest.json`. `publish` starts only when BOTH are
  green, checks the files against the checksums `package` reported, and uploads. A push to `main`
  runs all of it except the upload.

`tauri build` makes its own web build (`beforeBuildCommand`), so the packaged bundle was never the
one the gates measured; `installer-smoke` is what covers the packaged one. Every run step declares
`shell: bash`; the action runs on both ubuntu and windows, so the shell is never the runner's default
by luck.

The release gate is the authoritative one; a local tag or a local upload skips it. `npm run
tauri:release` refuses locally on purpose.

## Rules

1. **Never raise a ceiling to go green.** The lint cap, the bundle ratchet and any coverage floor
   ratchet **down**. Lower the cap in the same change that removes the warnings.
2. **Prove red before green.** Reproduce the defect (or the failing check) first; a fix with no
   observed failure is a guess.
3. **One heavy gate at a time, on an idle machine.** `render-probe` reports blank surfaces when it
   shares the machine with a build. An occupied port is not a nuisance: the probe refuses to drive a
   server it did not start, because a pass against another tree proves nothing.
4. **A check whose measurement is identical in two different states is measuring the wrong thing.**
5. **Overlays mount outside `<main>`.** Measuring `<main>` after opening one re-reports the previous
   surface and passes vacuously.
6. **`render-probe` is the only gate that sees a rendered row.** A component that returns clean and
   renders nothing passes every other gate. For a UI-only iteration, stop after the relevant phase:
   `PROBE_ONLY=core npm run render-probe` (dock + Chat + shell) or one of `settings`, `stale`,
   `sweep`, `skilldoc`, `postmortem`, `journal`, `composer`, `phone`. Unset = the full run, which
   remains the pre-push gate — a partial run cannot see a later surface.
   `PROBE_LANE=<lane>` runs one of the independent parts in `scripts/render-lanes.cjs` instead. The
   lanes together are the full run: CI gives each its own job, and `probe:fast` runs them at the same
   time when the machine has the room.
7. **Do not add another contract without saying why the existing ones cannot reach it.** The list
   is deliberately small; it is not a test suite waiting to grow.

## Definition of done

The gates above say what can be proven. These five rules say when a change may be called done.
They are the repo's copy of the `prove-it` skill, applied to the tools this repo has.

1. **Done means proven.** "Done", "fixed" or "works" comes with evidence: the gate output for the
   change type (table below), and for anything rendered, the running app (`npm run control`, or the
   browser preview) with a screenshot. End the report with what is proven and what no gate covered
   ([What has no gate](#what-has-no-gate) lists the usual gaps).
2. **Use it like the trader would.** Types, lint and contracts prove the code agrees with itself.
   The last check drives the app through [feature-map.md](feature-map.md) testids; a hand-check
   sequence that worked belongs in `render-probe` or a contract so it reruns.
3. **The builder does not grade itself.** Before a change is called done, a fresh context reviews
   it: `/code-review`, or a subagent given only the diff and the goal. Rule 4 of the list above is
   its mechanical half: a check that measures the same in two states is not a check.
4. **One-way doors get the owner or a hard block.** Everything else rides the gates.
   - Pushing or merging to `main`, and pushing any branch another session made.
   - A `v*` tag: it starts the release (`npm run tauri:release` refuses locally for this reason).
   - Raising any ceiling (lint cap, bundle ratchet, file-size ceilings, palette ceiling).
   - Real orders: the trader approves each one in the app (owner ruling, 2026-12-25). An agent never
     sends or approves one, and sending without that approval needs a new owner ruling.
   - The desk's own permanent actions. Each already has a gate in code; a change may not weaken it,
     and an agent driving the desk does not take one without the trader's yes:
     deleting a skill (`src/services/learning/skills/writeSkill.ts` › `deleteSkillFile`, a confirm
     that says it cannot be undone), deleting a notebook file
     (`src/services/learning/notebook/notebookFiles.ts` › `deleteMemoryFile`, a destructive confirm),
     resetting every prompt (`src/services/infrastructure/PromptOverrideService.ts` ›
     `resetAllPromptOverrides`, hold to confirm), and a journal bulk delete once its 60-second undo
     has closed (`bulk-delete-gate-card`: review, reason, arm, confirm).
   - Not one-way, so the gates carry them: a backup restore
     (`src/services/infrastructure/backup/restoreBackup.ts` › `restoreBackup` takes a safety backup of the
     current profile first), a model's skill change (`skill_manage` keeps an undo snapshot), and the
     Start at login switch.
   - Granting Agent access **full** scope is the trader's decision, every time. Its hard block is
     `src/services/infrastructure/agentBridgeCore.ts` › `agentEvidenceHold`: an outside agent's
     signal is held until its session ran `trade_math` and a base rate.
5. **Every correction becomes a check.** When a correction repeats, the fix is a gate, not another
   prose rule: a pattern for `check:palette` or `check:boundaries`, a pure function for
   `check:contracts` (say why the existing ones cannot reach it, Rule 7 above), a testid row for
   `check:docs`, a phase for `render-probe`. Watch it fail on the broken state before trusting it.
   Prose goes into the Traps list in [AGENTS.md](../../AGENTS.md) only when no check can express it.

## Which gate does my change need?

| Change | Required |
|---|---|
| any TypeScript | `typecheck`, `lint` |
| `shared/*.cjs` | `typecheck:cjs` |
| `src-tauri/`, `crates/` | `cargo test --workspace`; `installer-smoke` (CI) before a release |
| `scripts/**` | `typecheck:scripts`; if it is a probe, the guards' parse + lint |
| UI, rendered text, a surface, a stylesheet | `build`, `render-probe`, and a look in a browser |
| a prompt or anything the model reads | `check:contracts` if pure; read the composed prompt |
| storage, Preferences, export | `render-probe` for the UI path; a manual export → wipe → import |
| docs | `check:docs` |
| a release | the whole ladder, through CI |
