# 0041 - Self-update: cooldown-cached registry check, explicit apply only

## Context

Feature 0059 (R1) asks gentle-ai's update semantics at full strength for
an npm-distributed server: check the registry for a newer
`gentle-mcp-server` behind a cooldown, and apply it only on explicit
request. (The user directive carried from feature 0054 forbids lite
adaptations; where this architecture cannot admit the full semantics,
the residual boundary is named below instead of papered over.)

An audit of the pre-existing surface fixed the starting point:

- The package is `gentle-mcp-server` (`package.json`), and the running
  version comes from the compiled-in `VERSION` constant in
  `src/version.ts`, pinned to the manifest by a test — a runtime read of
  `package.json` would silently drift on the published `dist` layout.
- `setup_status` is built in its MCP handler in
  `src/server/create-server.ts` (`summarize(state)` plus the
  uninitialized branch), and its output schema is published as a JSON
  contract (ADR 0037), so any new field is a versioned contract change.
- The home-store precedent is `JsonReviewModeStore`
  (`src/adapters/json-review-mode-store.ts`): JSON under
  `<GENTLE_MCP_HOME | homedir>/.gentle-mcp/`, atomic temp+rename saves,
  and a corrupt file that fails closed instead of throwing on read.
- The npm-cli.js precedent is the contracts drift test
  (`tests/mcp/server.test.ts`): `node <npm-cli.js>` spawned shell-free,
  because Windows `.cmd` shims cannot be spawned without a shell.

## Decision

- **Checks are cooldown-cached registry reads.** The pure policy lives
  in `src/domain/update-policy.ts`: `UPDATE_CHECK_COOLDOWN_MS` is 6 h
  (reference-product parity); `decideUpdateCheck` rechecks on force, a
  missing cache, a channel switch, malformed timestamps, and a
  `checkedAt` in the future (clock skew can only make a cache look
  fresher than it is). Only a successful fetch persists a fresh cache
  record — a failed fetch never updates the timestamp, so a persistent
  outage rechecks on every explicit invocation. The cooldown bounds
  active checks (explicit invocations); passive paths never fetch, so
  no bound is needed there; an explicit invocation against a down
  registry is bounded by the fetcher timeout, and since failures never
  refresh the cache timestamp, repeated explicit invocations recheck
  each time.
- **Channel is `latest` by default, `beta` on opt-in.** Resolution is
  option (CLI `--channel`) > `GENTLE_MCP_UPDATE_CHANNEL` env > default,
  trimmed and case-insensitive. An unknown channel on a passive check
  resolves to a `misconfigured` result without fetching or throwing —
  passive callers must survive config typos. On the apply path the same
  typo throws before any fetch or spawn: mutation fails loud.
- **Passive surfaces never fetch and never fail.** `cachedAdvisory()`
  reads only the cache (missing/corrupt/invalid → no advisory, never an
  error) and reports `stale` by age vs the cooldown. It backs the
  optional `update` field on `setup_status` and the `update` field of
  CLI `status`. `setup_status` adding an optional field is an
  additive-optional contract change: `REVIEW_INTEGRATION_CONTRACT_VERSION`
  bumps minor, `1.0.0` → `1.1.0` (ADR 0037), the `contracts/v1`
  directory is unchanged, and only the manifest version,
  `setup_status.output.json`, and its hash move.
- **Apply is explicit-only, and the host owns process lifecycle.** The
  CLI `update` verb checks by default (`--force` bypasses the cooldown,
  `--channel` overrides env); `--apply` runs `applyUpdate`, which
  resolves the target with a fresh fetch (never cooldown-stale
  knowledge), locates `npm-cli.js` by candidates —
  `GENTLE_MCP_NPM_CLI` env override, then beside the Node executable
  (`<dirname(execPath)>/node_modules/npm/bin/npm-cli.js` and
  `<dirname(execPath)>/../lib/node_modules/npm/bin/npm-cli.js`) —
  refusing while naming every searched path when none exists, then
  spawns `node <npm-cli.js> install -g gentle-mcp-server@<targetVersion>
  --registry <resolved registry>` shell-free with bounded output tail
  and a 5-minute timeout. Non-zero
  exit refuses with the installer output tail. Success reports the
  applied tag, the freshly resolved target version, and the restart
  note, and refreshes the cache. A check whose cache persist fails
  still reports its fresh result with `cachePersisted: false` — the
  fresh answer is never lost silently.
- **Versions are compared in the domain, validated at boundaries.** A
  hand-rolled semver compare (`compareVersions`: numeric core,
  prerelease below release, numeric-vs-alphanumeric identifier rules,
  build metadata ignored) and `isValidVersion` gate every string the
  registry or the cache claims. The adapter throws plain Errors naming
  the cause (HTTP status, timeout, missing dist-tag, invalid version);
  the service validates again before trusting a fetcher.

## Scope, honestly

Cooldown-cached registry checks with channel selection and
explicit-request apply for the npm package install — gentle-ai-grade
semantics adapted to npm distribution, with the boundaries named:

- **No background auto-apply — a stated refusal, not deferred
  capability.** A running server's files are never mutated under it;
  the host owns process lifecycle, so apply ends with "restart your
  host session to run the new version" and updates only take effect
  there. Nothing in the MCP server path fetches, spawns npm, or writes
  the cache except an explicit CLI invocation.
- **The verb covers the npm package install only.** Marketplace and
  OpenCode-plugin installs update through their own channels; this
  verb neither knows nor touches them. The committed plugin bundle is
  regenerated by its own pipeline (a separate step, not a side effect
  of `update --apply`).
- **npm-cli.js resolution is by candidates.** Shell-less spawn on
  Windows requires the real `npm-cli.js`, never the `.cmd` shim — the
  same lesson as provider capture. `GENTLE_MCP_NPM_CLI` is the
  documented override for unusual Node layouts; with no candidate
  present the verb refuses and names every path it searched.
  `GENTLE_MCP_NPM_CLI` and `GENTLE_MCP_NPM_REGISTRY_URL` are
  operator-trusted input in the same trust class as `PATH`/provider
  bin (feature 0057); the `npm-cli.js` basename rule prevents
  accidental execution of unrelated scripts, it is not a
  hostile-environment boundary.
- **Failed fetches never update the cache timestamp.** A persistent
  outage therefore rechecks per explicit invocation (each bounded by
  the fetcher's 10 s timeout); passive surfaces stay silent on the last
  known record, marked `stale` by the cooldown clock.
- **`status` keeps its established JSON-in-both-modes contract.** The
  advisory rides as a structural `update` field (omitted without a
  cache) rather than a human line appended after the JSON, which would
  corrupt every existing JSON consumer of the verb.

## Consequences

- An explicit `gentle-mcp update` answers "what channel, which version,
  how fresh" from one cooldown-bounded registry read, and `--apply`
  installs exactly the freshly resolved dist-tag target — or refuses
  before touching anything, naming why.
- Passive surfaces (`setup_status`, `status`) can show a newer version
  exists without ever performing network I/O or failing on a corrupt
  cache: the worst case of a typo'd channel or a broken cache file is
  silence, never a failed tool call.
- The published contract grows additively (`1.1.0`); every previously
  passing MCP consumer ignores the new optional field.

## Alternatives rejected

- **Silent background apply.** Mutating a running server's install
  tree under the host that owns its lifecycle would orphan the live
  process on stale bytes. Apply is an explicit CLI act that ends in a
  restart instruction, by design.
- **GitHub-releases fetching.** The npm registry is the distribution's
  source of truth: its dist-tags name what `npm install -g` would
  install, releases pages do not.
- **A semver dependency.** Version comparison here is one pure module
  with pinned ordering tests; a dependency would add supply-chain
  surface to answer a question the domain already owns.
- **Fetching on passive surfaces.** A `setup_status` call that hits the
  network or throws on a typo'd env var would make a read-only status
  tool slow and fragile for information a previous explicit check
  already cached.
