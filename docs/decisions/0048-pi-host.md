# 0048 - Pi host: config in `~/.pi/agent/mcp.json`, directory env override, wholesale skills, bare-`{url}` remote entries

## Context

Feature 0068 step 1 widens the domain for a future Pi host adapter
(adapter, CLI/TUI surfaces come in later chain steps) and records the Pi
facts that adapter must implement, from live evidence on this machine
(Pi 1.10.0) plus Pi's own bundled 1.10.0 documentation and gentle-ai's Pi
adapter conventions. No Pi adapter is registered by this step.

Live spike (read-only; exact commands and observed output shapes):

- `pi --version` → `1.10.0`. `PI_CODING_AGENT_DIR` is not set in this
  shell environment.
- `~/.pi/agent/` exists on this Windows machine and holds `bin`,
  `install`, `sessions`, `auth.json`, `models-store.json`,
  `settings.json`. `~/.pi/agent/mcp.json` does **not** exist;
  `~/.pi/agent/skills` does **not** exist.
- `~/.pi/agent/settings.json` keys (values not read for this record):
  `lastChangelogVersion`, `defaultProvider`, `defaultModel`,
  `defaultThinkingLevel`; no `packages` key. `pi list` → "No packages
  installed." `pi mcp list --json` → `{"servers":[],"errors":[]}`.
  `pi mcp --help` states it "Reads ~/.pi/agent/mcp.json and, in trusted
  projects, .pi/mcp.json."
- Pi 1.10.0 bundled docs (installed package
  `@earendil-works/pi-coding-agent@1.10.0`, `docs/`):
  `mcp.md:32` — user servers are read from `~/.pi/agent/mcp.json` under
  the `mcpServers` key; `mcp.md:44-60` — stdio entries are
  `{command, args}` and remote entries are bare `{url, headers?, ...}`
  with no `type` field; `mcp.md:81` — "`type` is optional. A `command`
  selects stdio and a `url` selects streamable HTTP"; `mcp.md:82` —
  SSE (`type: "sse"`) is rejected. `configuration.md:15` —
  `<agent-dir>/mcp.json`; `configuration.md:22` —
  `<agent-dir>/skills/` is the user skills directory.
  `environment-variables.md:81` / `pi --help` —
  `PI_CODING_AGENT_DIR` is the agent **directory** (default
  `~/.pi/agent`, overridden by `--agent-dir`).
- `engram --version` equivalent (`engram version`) → v3.7.2.
  `engram --help` lists `setup [agent]` with agents `(opencode, pi,
  claude-code, gemini-cli, codex, ...)` — a `pi` agent token exists.
  `engram setup --help` shows `usage: engram setup [<agent>]
  [--protocol=slim|full]`; no setup was run for this spike.
- gentle-ai reference (`internal/agents/pi/adapter.go`): Pi >= 0.99.0
  ships built-in MCP reading `mcp.json` under `mcpServers`
  (`adapter.go:23-26,37`); `AgentConfigPath` honors
  `PI_CODING_AGENT_DIR` as a directory with `~/` expansion and a
  real-user-home guard for absolute/relative forms
  (`adapter.go:441-507`); Pi Engram there is native-only via the
  `gentle-engram` npm package and never adds an engram MCP entry
  (`adapter.go:509-514`); skills ship inside npm packages and
  `SkillsDir` returns `""` (`adapter.go:388`, managed packages at
  `adapter.go:66-71`).

Unverified live (marked, never asserted): the on-disk shape of
`mcp.json` on this machine (file absent — shape above is Pi 1.10.0
bundled documentation plus gentle-ai's `mcp_config_test.go` fixtures,
e.g. `{"command":"npx","args":[...]}`); what `engram setup pi`
actually writes (setup not run — read-only spike); live skill
discovery from `<agent-dir>/skills/` (directory absent here; discovery
is documented in `skills.md:59` of the installed 1.10.0 package but was
not live-loaded); `PI_CODING_AGENT_DIR` redirection (env unset here).

## Decision

- **Config path: `~/.pi/agent/mcp.json`, OS-independent.** Pi uses the
  same `~/.pi/agent` layout on Windows (observed live above; Pi docs
  state the path without an OS split). The MCP section key is
  `mcpServers` — the existing `mcpConfigSection: 'mcpServers'`
  capability tag (`src/domain/host-manifest.ts:22`) fits unchanged.
  Stdio entries are `{command, args}` — the existing
  `stdioEntryStyle: 'split-command'` tag (`host-manifest.ts:24`) fits
  exactly (`mcp.md:49-52,64`).
- **Env override: honor Pi's own `PI_CODING_AGENT_DIR` directory
  semantics — not our file-path convention.** Claude/OpenCode adapters
  read a *file* path (`CLAUDE_CONFIG_PATH`, `src/adapters/hosts/claude.ts:47,61`;
  `OPENCODE_CONFIG`, `src/adapters/hosts/opencode.ts:50,123`). Pi's
  variable names an agent *directory* containing `mcp.json`,
  `settings.json`, and `skills/`; treating it as a file path would
  misplace every Pi layout root this adapter owns. The Pi adapter
  therefore resolves `<agent-dir>` from trimmed non-blank
  `PI_CODING_AGENT_DIR` (with `~/` expansion and gentle-ai's
  real-user-home guard for forms that escape home, per
  `adapter.go:441-507`), falling back to `~/.pi/agent`; an explicit
  `configPath` option still wins above the env, as in the existing
  adapters' layout precedence. Detection (ADR 0043 descriptors are
  home-relative) uses `.pi/agent` / `.pi/agent/mcp.json` relative
  paths; an env-redirected agent dir is a known detection residual
  for the adapter step to name.
- **Engram delivery: `engram setup pi` (live token `pi`) plus a stdio
  MCP entry in Pi's shape.** Engram v3.7.2 enumerates `pi` in
  `engram --help`, so the manifest's `engramPluginSetupAgent` is
  `'pi'`. gentle-mcp has no Pi package, so gentle-ai's native-only
  `gentle-engram` route (`adapter.go:509-514`) is not available here;
  capability equivalence is Pi's built-in MCP support reading the
  stdio entry from `mcp.json` (`mcp.md:32,44-60`), the same delivery
  shape setup uses for the other hosts. What `engram setup pi`
  writes was not verified live (read-only spike) — the adapter step
  verifies it before claiming parity.
- **Skills delivery: wholesale copy into `<agent-dir>/skills`
  (`skillDelivery: 'wholesale-copy'`).** Pi discovers directories
  containing `SKILL.md` recursively under its user skills directory
  (`configuration.md:22`; `skills.md:59`). gentle-ai ships skills
  inside its npm packages and copies none (`adapter.go:388`);
  gentle-mcp has no Pi package, so wholesale copy of the canonical
  skills into Pi's native discovery root is the capability-equivalent
  delivery — the same posture as OpenCode (`host-manifest.ts:30`),
  ledgered as owned files. Live discovery from that root is
  unverified on this machine (directory absent); the adapter step
  proves it with a real Pi load before closing.
- **Remote entries: a new capability tag is needed.** Pi remote
  entries are bare `{url}` (streamable HTTP selected by the presence
  of `url`, `type` optional — `mcp.md:53-57,81`). Neither existing
  `remoteEntryStyle` tag fits: `'http'` is Claude's typed shape and
  `'remote'` is OpenCode's (`host-manifest.ts:26,62`). The adapter
  step must add a new tag (e.g. `'url'`) to the
  `remoteEntryStyle` union and its validator set, deliberately, per
  ADR 0043's enumerated closed sites. An `{url}` entry must never be
  emitted as `{type:"http",url}` or `{type:"remote",url}`.
- **Domain widening lands persisted-shape-first.** This step adds
  `setups.pi` to the persisted record type and `parseProjectState`
  (`src/domain/project-state.ts:44,1270-1273`) and to `setupsSchema`
  (`src/server/create-server.ts:34-38`), so a pi setup record
  round-trips and survives `setup_status`/`project_init` output
  (published contracts regenerated additively). `withSetup`/
  `withoutSetup` stay generic and unchanged (`parseRecord` already
  takes `host: string`). The `HostKind` union itself is **not**
  widened in this step: widening it alone breaks compilation —
  observed `error TS2741: Property 'pi' is missing ... required in
  type 'Readonly<Record<HostKind, HostAdapter>>'` at
  `src/server/setup.ts:128`, because `HOST_ADAPTERS` registration is
  the adapter step's work. `HostKind` widens together with the Pi
  adapter registration and its manifest, per ADR 0043's closed-sites
  rule. Until then, host-validating paths derive from
  `HOST_ADAPTERS` keys exactly as they do for unknown hosts today:
  `getHostAdapter` rejects `pi` (`setup.ts:134-140`), `requireHost`
  rejects it (`src/cli.ts:220-224`), the `detectedHosts` enum stays
  `['claude','opencode']` (derived from registry keys,
  `create-server.ts:533`), and the context setups list stays
  registry-derived (`src/server/skills.ts:164-168`) — a stored
  `setups.pi` record is preserved by state/status but not yet
  surfaced as an installed setup anywhere.

## Scope, honestly

This step widens persisted state and status schemas and records the
Pi adapter contract. It registers no adapter, adds no CLI/TUI surface,
and changes no host-validating behavior: `pi` is accepted as stored
data and rejected as a setup target until the adapter step.

Residuals, named rather than hidden:

- **`HostKind` widening deferred to the adapter step** (evidence
  above). The union, `HOST_ADAPTERS`, the Pi manifest, and the
  `remoteEntryStyle` tag move together there.
- **Live-load proofs pending:** `engram setup pi` effects, skill
  discovery from `<agent-dir>/skills/`, and a real `mcp.json` written
  by setup and read back by `pi mcp list` are adapter-step
  verification, not claims of this record.
- **Env-redirected detection:** home-relative detection descriptors
  cannot see a `PI_CODING_AGENT_DIR`-redirected agent dir; presence
  there is reported only via the env-override rule ADR 0043 already
  states for config paths, and the adapter step must state its own
  residual precisely.

## Consequences

- A `setups.pi` record written by any future setup survives state
  round-trips and status output from this step onward; no state
  migration is needed when the adapter lands.
- The adapter step inherits a decided contract (paths, env semantics,
  engram token, skills posture, entry shapes, new remote tag) instead
  of re-deriving it; its closed-site edits are enumerated above.
- `setup_status`/`project_init` output schemas gain an optional `pi`
  setup property (additive; contracts regenerated by
  `npm run contracts:generate`, plugin bundle by
  `npm run build:plugin`).

## Alternatives rejected

- **Treating `PI_CODING_AGENT_DIR` as a file-path env like
  `CLAUDE_CONFIG_PATH`/`OPENCODE_CONFIG`.** Pi defines it as the agent
  directory (`environment-variables.md:81`); a file-path reading would
  point `mcp.json` resolution inside a file and lose `settings.json`/
  `skills/` roots. Directory semantics also match gentle-ai's Pi
  adapter, which honors the same variable the same way.
- **Mirroring gentle-ai's native-only Engram stance (no MCP entry).**
  That stance exists because gentle-ai ships `gentle-engram` as a Pi
  npm package; gentle-mcp ships no Pi package, so dropping the MCP
  entry would deliver no Engram to Pi at all. `engram setup pi`
  exists live (v3.7.2), and Pi's built-in MCP reads stdio entries —
  that is the capability-equivalent delivery.
- **Skills delivery `'none'` (gentle-ai's posture).** Correct for a
  product shipping a Pi npm package; for gentle-mcp it would mean Pi
  users never receive the canonical skills. Wholesale copy into the
  documented discovery root costs one owned-files enumeration,
  already built for OpenCode.
- **Reusing the `'http'` remote tag for bare `{url}`.** The tag names
  Claude's typed entry shape; executing it for Pi would emit a
  `type` field Pi does not select on (`mcp.md:81`). A new tag makes
  the bare shape explicit and validator-checked.
- **Widening `HostKind` in this step.** Impossible without registering
  the adapter: `Record<HostKind, HostAdapter>` at `setup.ts:128`
  fails to compile (TS2741, observed). Persisted-shape widening plus
  deferred union widening gets the round-trip/status guarantees now
  without touching the registry.
