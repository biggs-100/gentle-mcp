# Next session

## Where we are

Release 1.3.0 is prepared and tagged. Tag `v1.3.0` points at `d5016c5`
(docs commit recording the CI fix) and is pushed on origin. The first
publish attempt failed on Linux tests (a Windows-only failure injection
from 0058; fixed test-only in `203fede`). The second attempt went green
through build and test, built the exact tarball (142 files, 385.1 kB),
and was rejected at publish with `ENEEDAUTH`: npm trusted publishing is
not configured for `gentle-mcp-server` on npmjs.com. The package is
therefore **not published yet** — the registry still serves only 1.0.0,
and the changelog says so honestly.

The `master` branch itself has not been pushed (only the tag was).

## What was measured

- Full suite green locally (827 tests) and in the CI Linux build job.
- The publish workflow's build/test/pack steps pass end to end on the
  tagged tree; only the final publish step fails, on auth configuration.
- The real-host smoke (loading the plugins in a genuine Claude Code /
  OpenCode session and calling `health`) remains unrun — a manual gate
  pending since 1.2.0, recorded in the changelog's honest pending item.

## Decisions waiting on the human

1. **Configure the npm trusted publisher** for `gentle-mcp-server`
   (repo `biggs-100/gentle-mcp`, workflow `publish.yml`), following
   `docs/trusted-publishing.md`. Then re-run the publish workflow
   (failed-job rerun or `workflow_dispatch`); the tag is already in
   place, no re-tagging needed.
2. Push `master` when convenient (hygiene; the tag is already remote).
3. Run the real-host smoke before relying on 1.3.0 in production.

## Standing residuals (recorded, not blocking)

- Live provider captures (claude/codex/pi) are fake-envelope pinned;
  a live capture is part of the manual smoke gate above.
- OpenCode spawn remains relay-only until a tool-restriction
  mechanism is verified live (ADR 0039/0046).
- Automated compatibility-diff verification for contract changes is
  deferred (ADR 0041): the drift gate catches unregenerated changes;
  breaking-change discipline is version bump + review.

## Suggested next features (need human approval, one at a time)

- Refusal-code ratchet (sibling of the dead-code ratchet, ADR 0047).
- TUI backup screens: list/restore/pin/delete over the 0058 services.
- Hosts beyond claude/opencode — **paused by explicit user decision**
  (recorded in the 0061 task doc); resume only on request.
