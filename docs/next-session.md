# Next session

## Where we are

`master` is pushed and in sync with origin at the close of a long working
session. Since the last handoff, these landed (each with its task doc,
review verdict and proof):

- **Pi host chain (0068-0070)**: domain widening + ADR 0048 (from a live,
  read-only Pi 1.10.0 spike), the Pi adapter (native `~/.pi/agent/mcp.json`
  registration, wholesale skills, backups, detection, Engram via the verified
  `engram setup pi` token), and the CLI/TUI surfaces with host lists derived
  from the adapter registry. Pi is the third supported host.
- **0071**: the Claude adapter honors `CLAUDE_CONFIG_DIR` (`<dir>/.claude.json`),
  the host's real variable, keeping `CLAUDE_CONFIG_PATH` as a compatible alias.
- **0072**: review lenses and verifier pinned to `subq/subq-savant-1.4` in
  `odd/review.toml` and the global review file.
- **0073/0074**: provider-bound OpenCode capture with a locked-down inline
  agent (tool-restriction verified live), plus the `run` subcommand fix the
  first live capture caught. OpenCode is no longer relay-only.
- **0075**: refusal-wording ratchet (the sibling ADR 0047 deferred), with a
  frozen baseline that may only shrink.
- **0076-0083**: the installer-ecosystem chain - component catalog model and
  data, `setup --component`, ledger merge and component-aware uninstall,
  `sync` verb, managed marker-block regions, presets (host-aware expansion),
  and the TUI component picker.
- **0084-0085**: personas as a catalog kind with `instructionBlock` delivery
  as managed blocks in each host's verified instruction file
  (`CLAUDE_CONFIG_DIR`/`~/.claude/CLAUDE.md`, `~/.config/opencode/AGENTS.md`,
  `<agent-dir>/AGENTS.md`).
- **0086**: subagent and command component kinds with shipped trees and
  shared confined Markdown loading.

Release 1.3.0 is still **not published**: tag `v1.3.0` exists on origin, npm
serves 1.0.0, and the publish workflow was rejected with `ENEEDAUTH` because
npm trusted publishing is not configured for `gentle-mcp-server` on
npmjs.com. Everything since is unreleased work on master.

## What was measured

- Full suite green at every close; the last close is **1077 tests** (1074
  pass, 3 pre-existing platform skips).
- Real-host handshakes proven live in temp homes/projects (no real host
  config mutated): Pi connected via `pi mcp list`, an OpenCode session called
  `mcp__gentle-mcp__health` and got `{"status":"ok","service":"gentle-mcp"}`,
  Claude Code connected from a project `.mcp.json`.
- OpenCode tool-restriction verified live: a deny-all agent with only
  read/glob/grep refused shell and writes and created no file.
- Pi supports MCP natively since 0.99.0 (verified on pi.dev docs), so Pi
  registration is a plain `mcpServers` entry.

## Decisions waiting on the human

1. **Configure the npm trusted publisher** for `gentle-mcp-server` (repo
   `biggs-100/gentle-mcp`, workflow `publish.yml`) per
   `docs/trusted-publishing.md`, then re-run the publish workflow on the
   existing `v1.3.0` tag. Consider whether the next release should be cut
   first, since master carries a large unreleased body.
2. Run the real-host smoke interactively: load the plugins in genuine Claude
   Code / OpenCode sessions and call `health`; for Pi, a real `pi mcp list`
   reading a config gentle-mcp wrote, a real `engram setup pi`, and live
   skill discovery.
3. Run live provider captures with a real model when quota allows.

## Standing residuals (recorded, not blocking)

- Review follow-ups frozen in task docs: two reliability WARNINGs in 0079
  (per-file catalog drift inside a component; concurrent same-host save),
  one in 0084 (`sync`'s mass-retirement guard keys on catalog length, now
  unreachable), three in 0085 (block-ledger union, restore kept-modified
  guard for block records, catalog-drift trust path).
- Host delivery of subagent/command kinds: capabilities exist, no host
  declares them yet (verified dirs pending).
- Automated compatibility-diff verification for contract changes is
  deferred (ADR 0041).
- Hosts beyond claude/opencode/pi remain **paused by explicit user
  decision** (0061, reaffirmed): add one only when the human picks it, then
  at full parity.
- Model reality on this machine: free and OpenCode Go quotas can run out,
  and `subq/subq-savant-1.4` is slow for reviews (repeated timeouts). The
  working route was to answer the exact odachi review prompt with the
  `odachi-reviewer` subagent in-session and attach the JSON.

## Suggested next features (need human approval, one at a time)

- Deliver subagent/command components per host (verify each host's dirs).
- Review-transaction residuals (immutable bundles/CAS, export/import,
  repair/recover, multi-process store).
- Bench with real journeys (beyond the offline skill-triggering proxy).
