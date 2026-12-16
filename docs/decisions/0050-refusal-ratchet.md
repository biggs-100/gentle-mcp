# 0050 - Fail the suite on refusal wording drift against a frozen baseline

## Context

ADR 0047 (c) named this gate and deferred it: "gentle-ai also ratchets
refusal-wording drift; its sites here are refusal codes, a different surface
with different semantics. It is a sibling pattern, not part of this gate, and
remains unbuilt." This ADR builds the sibling. The source pattern is
gentle-ai's `internal/cli/refusal_resolution_ratchet_test.go` and its
`.refusal-ratchet-baseline.txt`: a refusal is the sentence an operator reads
when the product stops, and the failure that matters is not a crash but a dead
end - a refusal that names no way out, or one whose wording silently drifts
after the exit it named was removed. Nothing in this repo failed on that: the
messages were ordinary string literals and templates, invisible to the compiler
and to the dead-code ratchet (dispatch-reachable code is "live").

Measured on this host before the baseline was frozen (51 source files under
`src/`: 50 `.ts` plus `src/tui/app.tsx`): **325 refusal-origin sites = 322
violations + 3 messages naming a `gentle-mcp` continuation + 0 annotated**;
**20 unanalyzable** constructions (message built at runtime); **0 marker
problems**; the frozen baseline holds **322 entries**. The census is what the
baseline freezes - violations only, never the compliant sites.

## Decision

- **Ratchet script.** `scripts/refusal-ratchet.mjs` (plain ESM, mirroring
  `scripts/deadcode-ratchet.mjs`: exported pure helpers, a main guard,
  fail-loud). It parses every `src/**/*.ts` - and `.tsx`, because the shipped
  `tsconfig.json` includes `src` whole and `src/tui/app.tsx` ships from the
  same tree - with the TypeScript compiler API (`ts.createSourceFile`, no
  type-checking, no emit; the devDependency already exists). No build is
  required and nothing is written in check mode.
- **Sites are collected by carrier, not by constructor name.** Three carriers,
  mirroring gentle-ai:
  1. `new <XError>(<message>)` anywhere - thrown, returned, or passed to a
     promise - where the message is statically known: a string literal, a
     no-substitution template, or a template whose substitutions normalize to
     a placeholder. The message is the **last argument**: this project's typed
     refusals are code-first, sentence-last
     (`super(\`${code}: ${message}\`)` in `LensExecutionRefusedError` and
     `ProbeTreeRefusedError`), while `Error` takes one message.
  2. A `return` of a statically known string from a method named `Error()`
     (the value that method returns IS the sentence the operator reads). No
     such method exists in `src` today; the carrier is implemented so the
     shape cannot move out of coverage unnoticed.
  3. Every member of an exported `*_REFUSALS` const array
     (`EXECUTION_REFUSALS`, `PROBE_REFUSALS`): a closed refusal set is a
     refusal surface even when no throw site quotes it.
- **Normalization.** The message is the cooked literal text; every template
  substitution becomes the fixed placeholder `${…}`; every whitespace run
  (spaces, tabs, CRLF) collapses to one space and the result is trimmed. An
  expression change does not churn the baseline; a wording change does.
- **Identity and multiplicity.** `<repo-relative path, forward slashes>
  "<normalized message>"` (the message JSON-quoted), never a line number, so
  an unrelated edit above a site does not churn the baseline while editing the
  message re-opens the question. Comparison is a multiset like the dead-code
  ratchet: two identical normalized messages in one file are two entries, and
  resolving one of two is still a diff.
- **Classification.** Each site either (a) names a runnable continuation
  (`/gentle-mcp\s+[a-z]/`), (b) carries an adjacent
  `// refusal:by-design <shape>: <reason>` marker - on its line or the line
  above; shape from the closed vocabulary `operator-knowledge`, `world-action`,
  `human-authority`; reason non-empty - or (c) is frozen in the baseline. A
  site matching none is a violation. A marker attempt that is malformed, names
  an unknown shape, sits on an unanalyzable message, or is adjacent to no site
  is a hard failure, never a pass: a marker that cannot be trusted poisons the
  exemption it grants.
- **Frozen baseline, shrink-only.** `.refusal-baseline.txt` (repo root, UTF-8,
  LF) carries a `#` header plus sorted entries with repeats. Check mode fails
  on `new` (violations beyond the baseline), `unmatched` (a baseline entry
  matching no analyzed site at all) and `tighten` (a baseline entry whose site
  now names a continuation or is annotated). Unmatched is a failure, not a
  note, because fixed-vs-lost-coverage is indistinguishable from here. The
  baseline only shrinks, by a deliberate, diff-visible
  `npm run ratchet:refusals -- --update`. Counts (sites, violations,
  baseline, new, unmatched, tighten) print either way.
- **Suite wiring.** `npm run ratchet:refusals` runs the script. One test in
  `tests/mcp/server.test.ts`, beside the dead-code ratchet tests, spawns it
  with bare `node` and asserts exit 0; it never spawns an npm build (mid-suite
  `dist/` rewrites race parallel test files importing from it).
- **Fail loud.** A missing source tree, an unreadable file, a parser producing
  no source file or parse diagnostics, a marker problem, or a walk that
  collects no sites at all is a failure - never an empty pass.

## Scope, honestly

Residual gaps, named rather than hidden (the same honesty gentle-ai's header
keeps):

- **(a) Only error constructions and the three carriers are seen.** A refusal
  printed directly (`console.error`, `process.stderr.write`), thrown as a
  non-Error value, or expressed only as an MCP envelope reason code is not
  collected. Those need their own collectors and their own baseline.
- **(b) Sentences composed only inside a constructor's `super(...)` are not
  collected.** `ConsentRequiredError`, `CorrectionBudgetExceededError` and
  `CorrectionContextExceededError` build their sentence there; their call sites
  are counted unanalyzable. `super()` is a call to the base constructor, not a
  `new`, and the parent-decided carrier list does not include it.
- **(c) Runtime-composed messages are counted, never analyzed.** 20 sites
  today pass a variable, a call, or a concatenation as the message; they print
  as unanalyzable. Governing them means deciding whether a `+` is terminal
  framing or plumbing - a judgment this walk cannot make.
- **(d) The continuation pattern is a shape, not a resolution.** It credits
  prose like "gentle-mcp state file" exactly as gentle-ai's own pattern does,
  and it cannot catch a WRONG named continuation - one that parses, runs, and
  does not help. Only outward-facing tests that dispatch the named command can
  prove that, case by case.
- **(e) The placeholder erases the expression.** Two sites differing only in
  what they interpolate share one normalized message; multiplicity keeps them
  apart, but their identity does not distinguish them.
- **(f) One file per analysis.** Unlike gentle-ai, guidance composed from a
  helper in another file is not resolved into the message: a template
  substitution is always `${…}`.

## Consequences

- New refusal wording with no named exit fails the suite, and so does removing
  a frozen refusal or making one compliant: both are deliberate `--update`s,
  never silent passes.
- Editing any refusal's message re-opens the question for that site: the
  baseline entry no longer matches and the update diff shows exactly which
  sentence moved.
- The gate adds no dependency: the TypeScript compiler is already a
  devDependency, and the walk fails loudly when it sees nothing.
- The shipped build is untouched; the ratchet only reads `src/` and the
  baseline.

## Alternatives rejected

- **A clean gate (zero violations) at birth.** Hundreds of refusal sites
  already exist; demanding zero means the guard never exists. Freezing today's
  violations and refusing growth is the part that pays for itself.
- **Keying on line numbers.** Every edit above a site would churn the
  baseline, and a moved refusal would read as new. Path + message keeps the
  diff about wording.
- **A set instead of a multiset.** Two identical refusals in one file would
  collapse to one entry; adding the second, or fixing one of two, would pass
  silently - the exact bug class ADR 0047 closed for dead code.
- **Treating a stale baseline entry as a note.** A frozen entry matching
  nothing is either progress or lost coverage; from the script they look
  identical, so both fail and a human decides at `--update`.
- **Auto-shrinking the baseline.** A baseline that loosens itself when code
  improves is weakening dressed as hygiene.
