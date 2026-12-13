---
name: slices
description: Use when a request does not fit in one commit, when deciding where to start, when the diff grows past reviewable size, or when understanding what to touch took more than a few reads. Split into deliverable behaviors that each leave the repository green.
---

# Slices

Split by deliverable behavior, never by files or layers. Each slice
leaves the repository green and lands as its own commit with its test
and its documentation — there is no later step called "tests" or
"docs".

## Rules

- Order by risk, not by comfort: first what can bring the design down
  (the contract, the data), then what builds on top.
- The first slice produces evidence fastest: something observable
  working before investing in the rest.
- Aim for ~400 authored lines per slice (additions plus deletions,
  generated files excluded). Past that, the remainder is its own
  feature — split on that note, never by shrinking code, deleting
  tests, or squeezing whitespace.
- If a step needs "and", it is two steps.
- Every slice cites the requirement it satisfies. A slice that cites
  none is extra work or a missing requirement — ask, do not assume.
- Never commit with red tests "so the work is not lost", and never mix
  a refactor with a behavior change in one slice.

## Delegation

- Delegate a slice to a subagent only for real parallelism or a long
  session — never for size or file count alone.
- A delegated slice states its allowed file surfaces, its verification
  commands, and its return bound up front; what comes back is evidence
  (commands run, observed results), not a summary of intentions.
- One writer at a time on shared files. Reading that prepares a write
  belongs to the writer doing that write.
