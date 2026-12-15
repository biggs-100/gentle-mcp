# 0034 - Materialize the frozen candidate into a probe tree for refutation

## Context

Feature 0051 shipped `review_relay_refute_request` /
`review_relay_refute_submit` (ADR 0033): one blocker refutation can be
relayed through the host agent, which runs the composed prompt with its own
subagent mechanism between two MCP calls. The prompt carries the frozen
manifest and the tracked patch, so the refuter reasons over exactly the
evidence the candidate was frozen from - but it reasons over text. It cannot
run the code, reproduce the blocker, or check a claim against the bytes as
they stood at freeze time; whatever it cites, it cites from the patch.

ADR 0033 deferred this step explicitly: gentle-ai materializes a probe tree
from the frozen candidate and replays one command there. This repo's frozen
candidate stores a manifest (`FrozenFile[]` in `src/domain/review.ts`:
path, sha256, size, lineCount, deleted/binary flags - hashes only, no
bytes) plus `diffSha256`, `baseRef`, and the tracked `patch` captured by
`captureDiff`. Materialization therefore has to reconstruct the tree from
those parts and prove, entry by entry, that the bytes match the manifest
before a refuter is pointed at them.

## Decision

- **One probe tree per relayed refutation request, materialized by a new
  port.** `src/ports/probe-tree.ts` declares
  `MaterializeProbe = (request) => Promise<ProbeMaterializationResult>`
  over `{ projectRoot, baseRef, patch, frozenFiles }`, returning
  `{ probeDir, verifiedFiles }`. `ReviewServiceDeps` gains an optional
  `materializeProbe`, defaulted in the constructor preamble to
  `createProbeMaterializer()` exactly like `captureDiff`.
  `relayRefuteRequest` calls it after the existing pre-checks, the
  candidate-hash comparison and the prompt-budget check - so a moved
  candidate (`candidate_moved`) refuses before anything is materialized -
  then passes `probeDir` into `composeRefutationPrompt` and returns it on
  the request object. `executeLens` and the lens relay do not materialize
  in v1. The result also carries `dispose()` removing the whole probe root:
  a successful request never calls it (the host uses the tree under ordinary
  OS-temp lifetime), but a refusal after materialization - the final
  prompt-budget check - disposes before propagating, so no tree strands.
- **The prompt points at the tree only when there is one.**
  `composeRefutationPrompt` gains an optional `probeDir`; when present it
  adds a section naming the absolute probe path and instructing the refuter
  to reproduce the blocker by running commands inside that tree and to cite
  `path:line` from it. When absent, the composed prompt is byte-identical
  to the pre-probe form.
- **The tree is built outside the project, fresh every time.** The adapter
  (`src/adapters/probe-tree.ts`) creates a unique `mkdtemp` root under
  `os.tmpdir()` (`gentle-mcp-probe-` prefix) with the tree inside it and
  never writes inside `projectRoot`. The base tree comes from git plumbing
  that needs no repo registration and no tar: `GIT_INDEX_FILE=<tmpindex>
  git -C <projectRoot> read-tree <baseRef>` then `git checkout-index -a -f
  --prefix=<tree>/`, skipped when `baseRef` is `""` (unborn HEAD). The
  tracked patch is written to a temp file inside the probe root (never
  inside the tree) and applied with `git apply` at the tree root - verified
  experimentally to work outside a repository, so no throwaway `git init`
  is needed; an empty patch is skipped because `git apply` refuses empty
  input. Git is spawned via argv arrays only, never a shell string.
- **Capture semantics the mechanism adapts to.** `captureDiff`'s patch is
  `git diff --binary` output (textual binary deltas included) decoded as
  UTF-8, so `git apply` can replay it, binary files included. Untracked
  files are not in the patch at all - only in the manifest - so the overlay
  below is what brings brand-new files into the tree. Deleted files appear
  both as patch hunks and as `deleted` manifest entries.
- **The manifest overlay verifies before it writes.** After the patch,
  `deleted` entries are ensured absent. Every other entry whose probe file
  already hashes to the manifest sha256 is kept; otherwise the live
  worktree file is read, its sha256 is verified against the manifest entry
  before a single byte is written, and only then copied in. A symlinked
  source refuses as `probe_symlink_refused`; an entry over a 16 MiB sanity
  cap, an escaping resolved output path, or a hash mismatch refuses as
  `probe_materialization_failed` - the two codes of the new closed
  `PROBE_REFUSALS` set in `src/domain/probe-tree.ts`, carried by
  `ProbeTreeRefusedError` with the code as message prefix, mirroring
  `LensExecutionRefusedError`.
- **A final pass proves the whole manifest.** Every entry is re-checked
  against the finished tree: non-deleted files exist with matching sha256,
  deleted files are absent, anything else refuses. Extra base files absent
  from the manifest are legitimate refutation context and are not counted;
  `verifiedFiles` counts only verified non-deleted entries. On any refusal
  the whole probe root is removed (`fs.rm` recursive force) before the
  typed error propagates, and the service stores nothing.

## Scope, honestly

The probe tree guarantees bytes equal to the frozen manifest - every entry
hash-verified, deleted entries absent, symlinks and escapes refused,
untracked files (absent from the patch) overlaid from the worktree only
after their hashes verify. It does not guarantee more than that:
reproduction itself is still host-run. The refuter runs its own commands in
the tree and attests what it found; the server does not replay anything.
The next deferred step, still outstanding from ADR 0033, is server-side
replay of one agent-supplied command inside an identical probe tree.

Two honest limits of v1: the tree is unique per request and never reused,
so a refuter that mutates its tree has mutated only its own copy; and only
the refutation relay materializes - lens execution still reviews from the
prompt's patch and manifest alone.

## Consequences

- A relayed refuter can now reproduce a blocker against the exact frozen
  bytes - modified, untracked, deleted and base-context files alike -
  instead of reasoning over patch text alone, and what it submits still
  passes the same domain refutation rules as a direct `review_refute`.
- A candidate that cannot be materialized exactly (moved bytes, symlinked
  source, tampered manifest, oversized entry) refuses typed and stores
  nothing, leaving no probe root behind; the recovery is to fix the cause
  and re-request.
- The project worktree is never written to: all materialization happens in
  a temp tree the user's repo knows nothing about.

## Alternatives rejected

- **Storing candidate bytes in the manifest.** Carrying file content in
  the frozen manifest would make materialization trivial, at the cost of
  store churn and size on every review - bytes up to the capture cap,
  rewritten through the state store for what is a derived, rebuildable
  tree.
- **`git worktree add`.** It registers metadata in the user's repository
  (`.git/worktrees/…`) for what should be a throwaway temp tree, and
  cleanup on refusal becomes repo surgery instead of one `fs.rm`.
- **Reusing one probe dir per review.** A shared tree invites
  cross-request contamination: one refuter's mutations or a concurrent
  request's overlay would silently change another refutation's evidence.
  A unique temp tree per request costs a checkout and buys isolation.
- **Materializing for lens execution too.** Refutation is the consumer
  that needs runnable bytes; lenses reason over the prompt's patch and
  manifest, and materializing there would add the same cost and failure
  surface to a path that does not need it in v1.
