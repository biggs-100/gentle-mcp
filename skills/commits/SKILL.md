---
name: commits
description: Use when deciding what goes into a commit, how to split work into commits, or what a commit message and its Risk line should say. One task is one commit; tests and docs travel with the behavior they prove.
---

# Commits

A commit is one task-doc step and one revertible thing. If the message
needs "and", it is two commits.

## Rules

- The title says what changed **for the person using the project**,
  imperative, conventional type (`feat:`, `fix:`, `chore:`…). The how
  and the why belong in the body, not the title.
- Tests and documentation travel in the same commit as the behavior.
  There is no later "tests" or "docs" commit.
- Never mix a refactor with a behavior change in one commit: a break
  must identify which one caused it.
- The body says what a revert would take with it. If part of the change
  cannot be removed alone, it cannot revert alone — split it.
- Never add AI attribution lines. Conventional commits only.
- A PR's commits read in order and must be reviewable in ~20 minutes;
  past that, split the delivery into chained slices.

## The Risk line

Close the body with exactly one risk declaration:

- `Risk: none - <written reason>` — only when the change truly carries
  none of the risks below (docs-only, comments, pure renames).
- `Risk: data` — schema, stored records, backups, state files.
- `Risk: security` — permissions, secrets, personal data, input that
  decides whose data is read or written.
- `Risk: contract` — a shape someone else consumes: CLI flags, JSON
  output, file formats, MCP tool schemas.
- `Risk: concurrency` — shared state, locks, retries, background work.
- `Risk: delivery` — the path a person installs or upgrades through.
- `Risk: no-test` — the change cannot produce a runnable test; say why
  in the body.

A named risk is not decoration: it decides the review lens and whether
an independent verification is owed before the commit lands. A missing,
unknown, or bare `none` is invalid on non-passive code.
