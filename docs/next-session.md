# Next session

## Where we are

Four features landed locally this session, none pushed yet:
0067 (TUI backup screens: list/restore/pin/delete over the 0058 services),
and the Pi host chain — 0068 (domain widening + ADR 0048 from a live,
read-only Pi 1.10.0 spike), 0069 (Pi adapter: native `~/.pi/agent/mcp.json`
registration, wholesale skills, backups, detection, engram via the verified
`engram setup pi` token), 0070 (CLI/TUI surfaces: host lists now derive
from the adapter registry). Pi is the third supported host after Claude
Code and OpenCode, at the same grade; the pause on the remaining hosts
stands — a host is added only when the human decides to use it.

Release 1.3.0 is still **not published**: tag `v1.3.0` exists on origin,
npm still serves 1.0.0, and the publish workflow's last attempt was
rejected with `ENEEDAUTH` because npm trusted publishing is not
configured for `gentle-mcp-server` on npmjs.com. `master` carries the
post-tag commits (0065-0070 era) that are not pushed yet.

## What was measured

- Full suite green at every close: 873 tests (870 pass, 3 skipped) at
  0070, up from 849 at 0067; each feature closed with `odachi check --run`
  proof and a reliability review verdict for its exact tree.
- Pi ground truth was verified live and read-only (Pi 1.10.0 on this
  machine; `engram setup pi` token confirmed in engram v3.7.2 help; Pi's
  bundled docs for `mcp.json` shape and `PI_CODING_AGENT_DIR` directory
  semantics). No Pi config was written and `engram setup` was never run.
- Pi 0.99+ ships built-in MCP (verified on pi.dev docs), so Pi
  registration is a native `mcpServers` entry — no adapter extension.

## Decisions waiting on the human

1. **Configure the npm trusted publisher** for `gentle-mcp-server`
   (repo `biggs-100/gentle-mcp`, workflow `publish.yml`), following
   `docs/trusted-publishing.md`. Then re-run the publish workflow
   (failed-job rerun or `workflow_dispatch`); the tag is already in
   place, no re-tagging needed.
2. Push `master` when convenient (hygiene; several feature commits are
   local-only since 0069; the tag is already remote).
3. Run the real-host smoke before relying on 1.3.0 in production. For Pi
   that now includes the ADR 0048 live residuals: a real `pi mcp list`
   reading the `mcp.json` gentle-mcp wrote, what a real `engram setup pi`
   writes, and live skill discovery from `<agent-dir>/skills/`. The
   README smoke gate still names only the two plugin hosts (Claude Code,
   OpenCode); Pi has no plugin envelope to load.

## Standing residuals (recorded, not blocking)

- Live provider captures (claude/codex/pi) are fake-envelope pinned;
  a live capture is part of the manual smoke gate above.
- OpenCode spawn remains relay-only until a tool-restriction
  mechanism is verified live (ADR 0039/0046).
- Automated compatibility-diff verification for contract changes is
  deferred (ADR 0041): the drift gate catches unregenerated changes;
  breaking-change discipline is version bump + review.
- Hosts beyond claude/opencode/pi remain **paused by explicit user
  decision** (0061, reaffirmed this session): implement one only when
  the human picks it to actually use, then at full parity.

## Suggested next features (need human approval, one at a time)

- Real-host smoke + live provider captures (closes the fake-envelope
  and OpenCode-relay residuals on evidence).
- Refusal-code ratchet (sibling of the dead-code ratchet, ADR 0047).
- Installer ecosystem beyond self-registration (the gentle-ai
  configurator shape), if it ever becomes the priority.
