# ADR 0004 - Skills served over MCP, with open-task context at SessionStart

## Context

Slice 3 must make the skill catalog reachable from inside a host session —
not only copied into host skill folders at setup time — and must put the
project's open tasks in front of the model at Claude SessionStart, the way
the static notice already puts `health` there. The catalog merges two
sources: the canonical skills shipped in this package (`skills/`) and
project-local skills a project keeps in `.agents/skills/`. The server must
stay stdlib + SDK only, read-only for these surfaces, and loud on malformed
skills rather than silently dropping them.

## Decision

- **Pure domain catalog** (`src/domain/skill-registry.ts`, stdlib-only):
  `parseFrontmatter` reads only the leading `---` block (`key: value` lines,
  surrounding quotes stripped, other keys collected as `extra`) and throws on
  a missing or unterminated block. `validateSkillEntry(dirName, frontmatter)`
  enforces the SEP-2640 name rule (1–64 chars, lowercase letters/digits and
  single hyphens, equal to the directory name) and a required description of
  1–1024 chars. `buildCatalog(inputs)` takes adapter-supplied
  `{dirName, files:[{relPath, sha256hex, size}], skillMdText}`, rejects
  duplicate names (including across sources), missing `SKILL.md`, malformed
  digests, more than 512 files, and more than 16 MiB total, and returns
  entries sorted by name: `{name, description, uri: skill://<name>/SKILL.md,
  resources: [{uri, digest: "sha256:<hex>", size}]}` sorted by path.
  There is deliberately **no reserved-substring name rule** (`anthropic` /
  `claude`): SEP-2640 SDK validation has none, so this catalog does not
  invent one; host registries own that policy.
- **Catalog adapter** (`src/adapters/skill-catalog.ts`): `loadCatalog`
  scans `<packageRoot>/skills/*` and `<projectRoot>/.agents/skills/*` (when
  present), collects `.md` files recursively (other extensions ignored),
  hashes bytes with `node:crypto`, and refuses — loudly — a skill directory
  without `SKILL.md`, any symlink/junction inside a skill, and any realpath
  that escapes its skill directory. `packageRoot` defaults relative to the
  built file (`dist/adapters/` → repo root) and is injectable for tests. The
  returned `readSkillFile(name, relPath)` re-checks confinement at read time.
- **Tools** (`src/server/create-server.ts`, service in `src/server/skills.ts`):
  `skills_list {projectPath?}` returns `{ok, skills, ttlMs: 300000,
  cacheScope: "public"}`; `skills_get {name, projectPath?}` returns one entry
  or a structured `ok:false` error; `context_get {projectPath?, maxTasks?,
  budgetChars?}` returns `{ok, context: {initialized, openTasks, setups,
  skills}, text}` where `text` is a deterministic rendering that never
  exceeds `budgetChars` (default 6000, hard cap 20000; task and skill lines
  are dropped from the end, then the text is sliced). All three are read-only
  and use the same `isError`/`ok:false` failure shape as the task tools.
- **Protocol extension (wired, not skipped).** The installed SDK
  (`@modelcontextprotocol/server` 2.5.0, `@modelcontextprotocol/server/ext/skills`)
  ships SEP-2640 support. Its contract, verbatim from `extension-DGup6IpU.d.mts`:
  "`SkillsExtension.attach(mcp)`: registers the skill resource template and
  the skills methods, then declares the capability. Must run before
  connecting." Attaching it registers the `skill://{+path}` resource
  template (so `skill://<name>/SKILL.md` and
  `skill://<name>/references/<file>` read back as `text/markdown`), the
  `skills/list` and `skills/get` methods, and the
  `capabilities.extensions["io.modelcontextprotocol/skills"]` capability.
  We attach it with a custom `SkillSource` backed by the same catalog
  loader as the tools. Two honest limits of that surface: the protocol
  carries no project path, so the extension serves the catalog for the
  server process working directory (per-project selection stays available
  through the tools' `projectPath`); and the extension only emits
  `ttlMs`/`cacheScope` on modern (>= 2026-07-28) protocol revisions, while
  the tools always carry them. Unknown skills/files on the resource surface
  return proper MCP errors (`ResourceNotFoundError` / invalid params).
- **CLI `context`** (`src/cli.ts`): prints the same `context` text as
  `context_get` (plain, or `--json` structured), reusing `buildContext` from
  `src/server/skills.ts`. Errors exit 1 with `gentle-mcp: <message>`.
- **Claude SessionStart hook**: still dependency-free Node `.mjs`. It parses
  `cwd` from stdin (fallback `process.cwd()`), runs
  `node <repo>/dist/cli.js context --project <cwd>` with a 5 s timeout, and on
  success injects `staticNotice + "\n\n" + contextText`. On any failure it
  injects only the static notice (which keeps the exact
  `{"status":"ok","service":"gentle-mcp"}` payload) and exits 0 — the hook
  never fails the session.
- **Notices**: the server notice and the OpenCode plugin instructions each
  gain one sentence naming `skills_list`/`context_get` (both stay < 2048
  chars with the health payload). `verifyEntrypoint` requires the three new
  tools in `tools/list`.

## Alternatives considered

- **Tools only, no protocol extension.** Rejected after inspection: the SDK
  already implements SEP-2640 (`SkillsExtension.attach`), so hand-registering
  a parallel `skill://` template would duplicate its validation, paging and
  error semantics for no gain. The tools remain because the protocol has no
  `projectPath` parameter and legacy-era clients get no cache fields there.
- **SDK `SkillCatalog.load(loadSkills)` over one folder.** Rejected: it
  catalogs a single storage root at attach time (async load, static
  snapshot). Our catalog merges package + project sources and is selected
  per call by `projectPath`, so a custom `SkillSource` over the shared
  loader is the smaller honest fit; it also keeps createServer synchronous.
- **Injecting per-message context in OpenCode.** Rejected for this slice:
  the OpenCode plugin already appends instructions per session; dynamic
  per-message injection is host-specific ceremony with no proven need yet.
- **Reserved-name rejection (`anthropic`/`claude` substrings).** Rejected:
  not part of SEP-2640 validation, and a stricter local rule would make the
  domain disagree with the SDK's own entry validation. Pinned by a test that
  such a name is accepted.

## Consequences

- A host can now discover and read skills over MCP (`skills_list`,
  `resources/read`, `skills/list`) instead of depending on setup-time copies;
  the copies still exist for hosts that load skills from disk.
- One malformed project skill (missing `SKILL.md`, symlink escape, duplicate
  name) fails catalog loads loudly as a tool/protocol error; the SessionStart
  hook degrades to the static notice rather than failing the session.
- `context_get` text is bounded and deterministic, so hosts can budget it;
  the structured `context` object is capped by `maxTasks` independently.
- The catalog is re-scanned from disk per call (small trees, local stdio);
  no caching layer to invalidate.

## Enforcement

- `tests/domain/skill-registry.test.ts` pins frontmatter parsing (quotes,
  CRLF, missing/unterminated), name/description rules, catalog sorting,
  duplicate rejection and caps, and the adapter's temp-dir behavior
  (digests/sizes/URIs, non-`.md` ignored, missing `SKILL.md`, junction
  escape rejected, cross-source duplicates, default package root).
- `tests/mcp/server.test.ts` drives `skills_list`/`skills_get`/`context_get`
  over real stdio (workflow digest vs file bytes, structured errors,
  uninitialized project creates nothing, budget and maxTasks caps), the
  `resources/read` and `skills/list`/`skills/get` protocol surfaces, the
  extension capability in `initialize`, and both hook paths (context
  injected for a prepared project; static-only fallback from a temp plugin
  layout without `dist/`).
- `tests/setup/cli.test.ts` pins the CLI `context` command (plain, `--json`,
  `--max-tasks`, missing project, bad flag value) and relies on
  `verifyEntrypoint` requiring the new tools.
- `tests/architecture/domain-purity.test.ts` keeps `skill-registry.ts`
  stdlib-only.
