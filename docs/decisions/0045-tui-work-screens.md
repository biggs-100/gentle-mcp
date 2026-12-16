# 0045 - TUI gains read-only tasks and reviews screens over injected loaders

## Context

Feature 0063 carries a direct user directive (from feature 0054): **no
lite adaptations** — full gentle-ai-grade TUI work visibility within this
step's scope (navigable lists + detail for both tasks and reviews),
residuals named honestly below.

An audit of the pre-feature code fixed the starting point:

- **The shell is one file with injected deps.** `src/tui/app.tsx` owns
  the menu (Setup, Status, Context, Uninstall, Exit), the screen state
  machine, and every keybinding; `src/tui/screens.tsx` does not exist.
  `TuiAppProps` takes `runSetup` (async), `runStatus`/`runContext`
  (sync, `() => unknown`, read structurally so the TUI never imports the
  server module) and `runUninstall` (async). `src/tui/run.ts` supplies
  the defaults and refuses piped stdio; `src/cli.ts` only calls
  `runTui({ projectPath, entrypoint })`, so new defaults in `run.ts`
  reach the CLI with no `cli.ts` edit.
- **Keybindings are uniform.** `↑`/`↓` and `k`/`j` move a selection
  wrap-around; Esc (and Backspace) go back one screen; `r` re-runs a
  read-only loader after its error panel. The context screen scrolls
  logical lines through a 20-line window (`CONTEXT_WINDOW`) with a
  `lines X-Y of Z` range header and clamped offsets — inline in
  `renderContext`, not a shared component.
- **The services already expose list+get.** `createTaskService`
  (`src/server/tasks.ts`): `list` returns summaries (id, title, status,
  evidenceCount, updatedAt); `get` returns the full task (requirement,
  evidence entries, lastReason). `createReviewService`
  (`src/server/review.ts`): `list` returns summaries (id, status,
  verdict when sealed, riskTier, revision = evidence length,
  evidenceCount, findingsCount); `get` returns the full review
  (findings with severity, lens, path/line, message and refutation
  fields). Neither list payload carries the detail entries, and neither
  service has a blocker count — a refuted or addressed (corrected)
  blocker must not count, which only the findings themselves can say.
- **The plugin bundle does not reach the TUI.** `build:plugin` bundles
  `src/index.ts`, which never imports `src/tui/` or `src/cli.ts` (the
  CLI loads the TUI lazily, and cli.ts itself is outside the bundle
  graph). This change needs no bundle regeneration.

## Decision

- **Read-only work visibility over injected loaders.** `TuiAppProps`
  gains `runTasks` and `runReviews`, mirroring `runStatus`/`runContext`:
  `() => unknown`, normalized structurally at the seam
  (`toTasks`/`toReviews`), so components never import server types and
  tests inject fakes exactly as they do for status/context. One payload
  per entity carries both the list row and the detail content.
- **The wiring maps existing services; it adds no service logic.**
  The `runTui` defaults build the loaders from `createTaskService` /
  `createReviewService` over a `JsonStateStore`: `list` for the rows
  (plus revision/evidence counts), `get` per entry for the detail the
  summary lacks (task evidence entries; review findings with severity
  and refutation). No new query, no new service method, no domain
  change. A loader throw (sync or async) lands on the existing error
  panel shape with the `r` retry hint.
- **Menu order: Setup, Status, Context, Tasks, Reviews, Uninstall,
  Exit.** Work visibility sits with the other read-only screens,
  before the destructive Uninstall. Existing menu-order pins were
  updated deliberately (header count 5 → 7, the Context-between pin,
  and the Uninstall navigation helper now walks five `j` presses).
- **Interaction parity, shared viewport math.** List selection moves
  with the menu keys (arrows/`j`/`k`, wrap-around); Enter opens the
  detail; Esc goes detail → list → menu; `r` refreshes. Detail scroll
  reuses the context screen's window: the offset clamp, the 20-line
  slice on logical lines, and the range header were factored into one
  `renderWindowed` helper inside `app.tsx` used by both new detail
  screens, instead of duplicating the context logic per screen or
  extracting a new `screens.tsx` file the codebase does not have.
  Task detail shows title, status, requirement, updated-at, last
  reason and every evidence entry (`[kind] ref — summary (recordedAt)`);
  review detail shows id, status, verdict when sealed, risk tier when
  present, revision, evidence count, and findings as
  `[severity] lens path:line: message` with a `(refuted by …)` marker
  when refuted and an `(addressed by …)` marker when addressed through a
  correction. Both lists show an explicit empty state — `(no tasks)`
  / `(no reviews)` — mirroring `(no context)`.
- **Mutations stay with MCP tools/CLI.** No task transition, evidence
  attach, or review action (capture, refute, seal, acknowledge) is
  reachable from the TUI. Evidence attestation and review mutations
  are CAS-bound tool contracts (`expectedRevision`, consent hashes);
  terminal keystrokes must not become a second, weaker path into them.

## Scope, honestly

- **Read-only only.** This step adds visibility, not actuation: no
  transitions, no attestation, no review actions from the TUI. A user
  who wants to change work still uses the MCP tools or the CLI.
- **Detail depth is bounded by what list/get already carry.** The
  loaders compose the two existing reads; nothing new was queried.
  Review evidence events, frozen-file manifests, and receipt internals
  are shown only as counts (evidence count, revision), not rendered —
  the detail is findings-and-verdict depth, not a payload dump.
- **Blocker count is derived at the seam.** `list` carries no blocker
  count, so the view-model counts blocker findings that are neither
  refuted nor addressed from the `get` payload; a review whose findings
  are absent from the payload reports the provided counts as-is.
- **The window helper lives in `app.tsx`, not `screens.tsx`.** The
  audit found every screen component already in `app.tsx`;
  creating `screens.tsx` for two screens would split the shell for no
  reader benefit. The shared helper is the reuse point; the context
  screen keeps its own inline rendering (unchanged behavior).
- **`cli.ts` untouched.** The audit showed the CLI's `tui` branch
  passes only project/entrypoint and `runTui` owns the dep defaults,
  so the new loaders wire through `run.ts` alone.

## Consequences

- An operator in the TUI can answer "what tasks exist, with what
  evidence?" and "what did reviews conclude, and which findings
  stand?" without leaving the shell or reading raw JSON.
- The injected-deps seam stays the only test surface: fake loaders
  pin list/detail/empty/error/scroll behavior in `tests/tui/app.test.ts`
  with no disk, store, or terminal.
- Adding a future read-only summary (budgets, receipt id) is a
  view-model field plus its `get`-side mapping at the same seam —
  no component ever learns a service type.

## Alternatives rejected

- **Actuating transitions from the TUI.** Bypasses the evidence-gated,
  CAS-bound tool contracts: a keystroke transition could not carry the
  attestation and revision checks those contracts exist to enforce.
- **Embedding services directly in components.** Breaks the
  injected-deps testability the TUI is built on — every screen would
  need a store and disk to render, and the fake-loader harness would
  stop proving the UI.
- **Rendering raw JSON payloads.** Unreadable in a bordered panel and
  leaks internal shapes (hashes, frozen manifests) as the interface;
  the view-model mapping at the seam is what makes the screens
  scannable.
