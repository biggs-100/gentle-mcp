# 0043 - Per-host adapters with capability manifests own layout, entry shapes, owned files, and detection

## Context

Feature 0061 carries a direct user directive (from feature 0054): **no
lite adaptations** — gentle-ai-grade host adapter semantics (adapter
abstraction + typed capability manifests + detection), derived from what
OUR setup actually does per host, with residuals named honestly below.

An audit of the pre-feature code fixed the starting point:

- `src/server/setup.ts` interleaved host-shaped decisions with
  orchestration: `defaultConfigPath` branched on the host
  (`CLAUDE_CONFIG_PATH`/`~/.claude.json` vs `OPENCODE_CONFIG`/
  `~/.config/opencode/opencode.json`), gentle-mcp/engram/codegraph/context7
  entry shapes branched (`mcpServers` split-command/`http` vs `mcp`
  local-array/`remote`), the engram plugin-setup agent argument branched
  (`claude-code` vs `opencode`), and three `host === 'opencode'` blocks
  gated the wholesale plugin copy (`plugins/opencode/gentle-mcp.ts`),
  the wholesale skill copies, and the backup-restore confinement roots.
  Claude setup owned no wholesale files at all: it writes only a merged
  entry into the shared config, and merged bytes are never ledgered.
- `src/domain/setup-plan.ts` held pure merge/remove math plus host-shaped
  wrappers (`mergeClaudeConfig`, `mergeOpenCodeConfig`, …) and host-typed
  primitives (`mergeServerEntry(config, host, …)`).
- Host ids (`'claude' | 'opencode'`) are **persisted** state keys
  (`HostSetupRecord` under `setups.claude`/`setups.opencode` in
  `src/domain/project-state.ts`); every other use site is derived from them.
- No host detection existed anywhere: presence was never probed.
- The reference (`gentle-ai/internal/agents`): an `Adapter` interface
  (identity, tier, `Detect(home)`, install command, config-path methods,
  system-prompt/MCP strategies, `Supports*` projections) plus a canonical
  `AgentCapabilityManifest` (`schemaVersion`, `agentId`, feature claims
  — outputStyles/slashCommands/fileSubAgents/skills/systemPrompt/mcp/
  workflows — implementation-routing facts, and contract claims with
  dormant/advertised exposures), validated by exact canonical equality and
  cross-checked against the adapter's legacy `Supports*` projections.

What we mirror from the reference: the port shape (components ask the
adapter instead of switching on host id), the typed manifest as the
adapter's executed source of truth, and fail-fast validation that the
manifest set is coherent. What we do not copy: fields with no backing
behavior in our setup (output styles, slash commands, file sub-agents,
system prompts, model pickers/assignments, per-host background launchers,
install commands — our setup never installs a host binary), and the
implementation-routing facts (orchestrator delegation policy is harness
concern, not a per-host setup fact). Our manifest declares only what our
audited setup steps genuinely differ on per host.

## Decision

- **Per-host adapters own everything host-shaped.** The port is
  `src/ports/host-adapter.ts` (`HostAdapter`); the implementations are
  `src/adapters/hosts/claude.ts` and `src/adapters/hosts/opencode.ts`,
  registered in `HOST_ADAPTERS` in `src/server/setup.ts` (validated at
  startup). Each adapter resolves layout (config path honoring home dir,
  the host's env override, and explicit `configPath`/`pluginsDir`/
  `skillsDir`/`backupsDir` overrides), owns its confinement roots for
  backup restore (exact files + subtrees), merges/removes MCP entries in
  its own shape, shapes stdio/remote entries, derives the
  `engram setup <agent>` tokens, enumerates and plans its wholesale-owned
  files, and evaluates its detection descriptors.
- **The manifest is executed code, not documentation.** Each adapter
  carries a `HostManifest` (`src/domain/host-manifest.ts`): persisted id
  (the existing `HostKind` union aliased as `HostId` — never forked),
  display name, `HostCapabilities` (MCP config section, stdio entry
  style, remote entry style, plugin delivery, skill delivery, engram
  plugin-setup agent — every field backed by an audited setup branch),
  and data-only detection descriptors (config-file path and directory
  relative to home; a `binary` kind exists for future descriptors).
  Adapters read their section/entry semantics from the manifest, and
  `validateHostManifests` (pure, domain-side) rejects duplicate ids,
  missing identity fields, unknown capability tags, and absolute or
  escaping descriptor paths. The registry validates the shipped set once
  at startup.
- **One enumeration of owned files.** `ownedFilePaths` and
  `planOwnedFiles` run the same canonical enumeration (wholesale plugin
  copy plus every `SKILL.md`/`references/**` file) in the opencode
  adapter; setup hashes exactly the planned paths into the 0056 ledger,
  so the enumerated set and the ledgered set cannot drift. Claude owns
  no wholesale files: both enumerations return empty, as before.
- **Orchestration stays host-agnostic above the port.** `setupHost`/
  `uninstallHost` keep owning backup → write → verify → rollback and the
  ledger; they now resolve layout, transforms, and owned files through
  the adapter and contain no per-host branches. Behavioural identity is
  the gate: every pre-existing setup/uninstall/ledger test passes
  unchanged (import-only test edits for the moved merge/remove wrappers).
  The shared pure merge math stays domain-side in `setup-plan.ts` as
  section-parameterized `mergeNamedServerEntry`/`removeNamedServerEntry`;
  the host-shaped wrappers moved to the adapters.
- **Detection surfaces on `setup_status`.** The tool gains an optional
  `detectedHosts: HostId[]` computed via the adapters' descriptors
  (presence-only local reads; never throws, never fetches). Additive-
  optional output ⇒ `REVIEW_INTEGRATION_CONTRACT_VERSION` minor bump
  1.1.0 → 1.2.0 per ADR 0037; only the manifest version and
  `setup_status.output.json` move in the published contracts.

## Scope, honestly

Per-host adapters with typed capability manifests at full strength for
the two supported hosts and every setup behavior that exists today.

Residual boundaries, named rather than hidden:

- **Additional hosts are subsequent per-adapter features.** Cursor,
  Copilot, Gemini, etc. are not claimed; the port is the contract a
  future adapter implements, and `HostId` stays the persisted
  `'claude' | 'opencode'` union until a feature extends it with a state
  story.
- **Gentle-ai-only surface is not claimed.** Model pickers/assignments,
  per-host background launchers, install commands, output styles, slash
  commands, file sub-agents, and system-prompt strategies have no
  counterpart in our setup and are not declared in our manifests.
- **Detection is presence-only.** No version probing, no PATH/binary
  resolution in the shipped descriptors (our only real presence signal
  today is the host's config files/directories), no fetching. An env-
  overridden config path also counts when it exists.
- **Persisted ids do not change.** `'claude'`/`'opencode'` remain the
  state keys; no migration is performed or needed.

## Consequences

- Adding a host means a new adapter against the port, its manifest, and
  a `HOST_ADAPTERS` registry entry. Registration is not free-standing,
  and the closed sites are enumerated rather than hidden: the persisted
  `HostKind` union in `project-state.ts` (and the `setups` record keys
  beside it), the closed capability unions in `HostCapabilities` and
  their validator tag sets in `host-manifest.ts`, and the published
  contract enum. These are compiler/validator-enumerated sites: a new
  host id or a new capability shape fails fast (type errors, startup
  manifest validation, `contracts:check`) until each union is extended
  deliberately. The runtime enum for `detectedHosts` is derived from the
  registry keys, so it moves with registration instead of duplicating
  the ids; the persisted union and capability unions still gate it.
  Erratum (feature 0062, ADR 0044): the two remaining runtime
  enumeration sites — `requireHost` in `src/cli.ts` and the context
  setups list in `src/server/skills.ts` — now derive from the same
  registry keys; help-text literals remain enumerated text.
  Changing the *behaviour* of an existing host is adapter-plus-manifest
  work: entry construction executes from the manifest style tags, and
  owned-file enumeration executes from the delivery tags, so flipping a
  tag changes what the adapter builds and enumerates.
- The capability facts setup executes on are typed, validated at
  startup, and unit-tested — a manifest/adapter drift fails fast instead
  of silently writing another host's config shape.
- `setup_status` consumers can see which supported hosts are present on
  the machine (additive-optional contract change, minor bump).
- Every previously passing setup/uninstall/ledger/contract test passes
  unchanged; the refactor is behaviour-identical by construction.

## Alternatives rejected

- **Branching inside `setup.ts` forever.** Each new host would add more
  unbounded per-host `if`s across layout, entry shapes, wholesale files,
  and confinement — the exact scatter this feature removes.
- **Manifest as documentation-only JSON.** A manifest nothing executes
  drifts from the adapter silently (the reference product's
  canonical-equality validation exists precisely to prevent this). Our
  adapters run on their manifests, and the registry validates them at
  startup.
- **Renaming persisted host ids to match the reference product.**
  `claude`/`opencode` are written into user project state; renaming
  would force a state migration for zero user benefit.
- **Copying the reference manifest fields wholesale.** Declaring
  capabilities our setup does not implement (install commands, model
  routing, system prompts) would be the lite-adaptation sin in reverse:
  a full-strength costume over behavior that does not exist.
