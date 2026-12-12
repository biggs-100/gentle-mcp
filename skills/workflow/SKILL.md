---
name: workflow
description: Use for multi-step feature or implementation work that needs planning, tracking, and verifiable evidence. Create one gentle-mcp task per deliverable behavior before writing code, attach evidence before marking it done, and record blockers instead of working around them silently.
---

# Workflow

Multi-step work is tracked as gentle-mcp tasks in the project state, one task
per deliverable behavior. The state machine is evidence-gated: a task cannot
reach `done` until evidence is attached to it.

## Procedure

1. Before code, create one task per deliverable behavior with `task_create`
   (short trimmed title; pass the requirement id/text when there is one).
2. When you start work, transition the task `pending -> in_progress`.
3. Do the work. While blocked, transition to `blocked` with a `reason`
   (`task_transition`); resume with `blocked -> in_progress`.
4. Attach evidence BEFORE transitioning to done:
   - produced artifacts and logs: kind `file` with the project-relative path
     as `ref` (the server hashes the file bytes; paths must stay inside the
     project);
   - test/build output: kind `command` with the command text as `ref` and
     the captured output as `output` (its sha256 is stored too);
   - notes and explanations: kind `note` with the text as `ref`.
5. Only then transition `in_progress -> done`. The server requires at least
   one `file` evidence item to reach done — `command` and `note` evidence
   alone are accepted as attachments but never satisfy that gate.

## Rules

- Evidence is append-only; attach the real output, not a paraphrase of it.
- Cancel with `task_transition` to `cancelled` when work is abandoned;
  `done` and `cancelled` are terminal.
- Consult `references/transitions.md` for the full transition table and the
  evidence rules before guessing an edge.
