# 0047 - Fail the suite on new dead code against a frozen ratchet baseline

## Context

Feature 0065 carries the direct user directive from feature 0054: no lite
adaptations — gentle-ai-grade ratchet semantics (a frozen baseline; the
CI/suite gate fails on new dead code), adapted to this codebase's compiler.
Until now nothing in this repo failed on unused code: the shipped
`tsconfig.json` leaves `noUnusedLocals`/`noUnusedParameters` off, so dead
imports and locals accumulated silently. Measured on this host before any
code was written (`node node_modules/typescript/bin/tsc -p tsconfig.json
--noEmit --noUnusedLocals --noUnusedParameters --pretty false`, plain
output): **2 diagnostics, both TS6133** —
`src/server/review.ts(75,3): 'REVIEW_LENSES' is declared but its value is
never read` and `src/server/setup.ts(3,63): 'readdirSync' is declared but
its value is never read`. That census is what the baseline freezes.

## Decision

- **Ratchet script.** `scripts/deadcode-ratchet.mjs` (plain ESM, mirroring
  `scripts/generate-contracts.mjs` conventions) spawns
  `node <node_modules/typescript/bin/tsc> -p tsconfig.json --noEmit
  --noUnusedLocals --noUnusedParameters --pretty false` shell-less with an
  argv array. `--pretty false` keeps the output machine-parseable
  (`path(line,col): error TS<code>: message`); `--noEmit` guarantees the
  check writes nothing, so the in-suite test cannot race parallel files
  importing from `dist/`.
- **A dead compiler is never a pass.** A missing `tsc`, a spawn failure, a
  signal, output on stderr, an exit status other than 0/2, unparseable
  output lines, or any diagnostic whose code is not an unused-code code
  (6133, 6138, 6192, 6196, 6198, 6199, 6205) fails loud naming the cause.
  Real compile errors are never silently absorbed into the baseline.
- **Symbol-identity normalization.** Each unused diagnostic becomes
  `<repo-relative path with forward slashes> <code> <symbol>`, where the
  symbol is the first single-quoted name in the message. Line/column are
  deliberately excluded: identity is the symbol, so an unrelated edit
  shifting lines does not churn the baseline (gentle-ai's baseline likewise
  keys on symbol identity, not positions). Fallback for unquoted messages
  (6192/6198/6199/6205 name no symbol): the whole message, whitespace
  collapsed — identity stays path + code + message.
- **Frozen baseline, strict symmetric diff.** `.deadcode-baseline.txt`
  (repo root) carries an optional `#` comment header (ignored on read) plus
  sorted entries, LF bytes — repeats included: the diff is count-aware
  (multiset), so duplicate baseline lines are legal and meaningful, and
  `--update` writes the sorted entry list with repeats. Default check mode
  compares the current multiset against the baseline multiset (for each
  key, `new = max(0, currentCount − baselineCount)` and `resolved =
  max(0, baselineCount − currentCount)`; any non-zero delta fails) and
  exits 1 listing `new:` and `resolved:` entries with their deltas; it
  prints counts (current / baseline / new / resolved) either way.
  Collapsing symbols through a set was the bug class this closes: two
  distinct dead symbols can share one normalized key (two unused locals
  with the same name in one file, or two unused imports hitting the
  unquoted 6192 fallback with identical message text), and a set-based
  diff collapsed them to one entry — adding a second such symbol, or
  resolving one of two, produced no diff and passed silently; comparing
  by multiplicity restores the fail-on-new-dead-code guarantee for
  duplicates. `--update` rewrites the baseline from the current
  diagnostics — the explicit, reviewable loosening/shrinking act, visible
  in the diff. The
  initial baseline freezes the measured census: 2 entries
  (`src/server/review.ts TS6133 REVIEW_LENSES`,
  `src/server/setup.ts TS6133 readdirSync`). A zero census would have
  produced a header-only baseline, compared cleanly.
- **Suite wiring.** `npm run ratchet:deadcode` runs the script. The test
  in `tests/mcp/server.test.ts`, beside the published-contracts drift test,
  spawns the script directly with bare `node` (like the contracts check
  post-0059-fix) and asserts exit 0; it must NOT spawn an npm build
  (mid-suite `dist/` rewrites race parallel test files; `--noEmit`
  guarantees no writes). The test comment states this.
- **No tsconfig change.** `noUnusedLocals`/`noUnusedParameters` stay OFF in
  the shipped `tsconfig.json`; the ratchet layers them via CLI flags only.
  Enabling them globally would break the build on the baseline entries
  before any migration path exists.

## Scope, honestly

The tsconfig `include` is `src` only, so the ratchet covers shipped code
exactly as the build does. Residual gaps, named rather than hidden:

- **(a) Test files are not ratcheted.** Files under `tests/` are outside
  the tsconfig `include`, so dead test helpers are invisible to this gate.
  Widening the include is its own decision: it would change what `tsc`
  type-checks for the build, not just what the ratchet scans.
- **(b) A symbol rename is one resolved + one new entry.** Renaming a
  baselined dead symbol surfaces as a removal and an addition, and check
  mode fails until `--update` freezes the new identity. That friction is
  intended: it makes the rename reviewable in the baseline diff instead of
  silently trading one dead symbol for another.
- **(c) The refusal-wording ratchet is deferred.** gentle-ai also ratchets
  refusal-wording drift; its sites here are refusal codes, a different
  surface with different semantics. It is a sibling pattern, not part of
  this gate, and remains unbuilt.
- **(d) Only compiler-visible dead code.** tsc's unnecessary-code reporting
  covers unused locals, parameters, imports, properties, and type
  parameters. Unreachable-but-referenced code, dead exports of used
  modules, and dead branches are not diagnostics and are not ratcheted.

## Consequences

- New dead code fails the suite with the exact path, code, and symbol, and
  resolving a baselined entry fails too — shrinking the baseline is a
  deliberate, diff-visible act (`--update`), never a silent pass.
- The ratchet adds no dependency: the compiler is already a devDependency,
  and the gate cannot pass by accident when the compiler dies.
- The shipped build is untouched: `npm run build` behaves exactly as
  before, because the unused flags live only on the ratchet's CLI.

## Alternatives rejected

- **Enabling `noUnusedLocals`/`noUnusedParameters` in `tsconfig.json`
  outright.** Breaks the build on the 2 census entries immediately, with
  no frozen-baseline migration path and no way to land incremental cleanup.
- **Auto-shrinking the baseline on resolve.** A baseline that silently
  loosens itself when code improves is weakening dressed as hygiene; the
  symmetric diff keeps every shrink a deliberate, reviewable `--update`.
- **External dead-code tooling or new dependencies.** Compiler diagnostics
  are sufficient (every unused-code class tsc reports is covered by the
  code set above) and the compiler is already a dependency; a second
  tool would add install surface for no wider coverage that matters here.
