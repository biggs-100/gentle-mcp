# Workflow task transitions

Statuses: `pending`, `in_progress`, `blocked`, `done`, `cancelled`.

## Transition table

| From | Allowed transitions |
| --- | --- |
| `pending` | `in_progress`, `cancelled` |
| `in_progress` | `blocked`, `done`, `cancelled` |
| `blocked` | `in_progress`, `cancelled` |
| `done` | none (terminal) |
| `cancelled` | none (terminal) |

- A same-status "transition" is invalid.
- `done` requires at least one `file` evidence item; `command` and `note`
  evidence alone do not satisfy the gate. Without file evidence the
  transition is rejected and the task stays `in_progress`.
- A transition may carry a `reason` (max 500 characters); it is stored on
  the task as `lastReason`, most recently last.

## Evidence rules

- Evidence can be attached only while the task is `pending`, `in_progress`,
  or `blocked`. Attaching to a terminal task (`done`/`cancelled`) rejects.
- Evidence is append-only: there is no removal or edit operation.
- Each evidence item records `id`, `kind`, `ref`, optional `summary`,
  `sha256`, and `recordedAt`.
- Kinds:
  - `file`: `ref` is a project path; the server hashes the file bytes
    (sha256). Absolute refs must be inside the project, `../` escapes and
    symlink escapes are rejected, directories are rejected, and files over
    10 MiB are rejected.
  - `command`: `ref` is the command text; `sha256` is the hash of that text.
    Pass `output` to also store `outputSha256`, the hash of the captured
    output. Command evidence is supplementary: it never satisfies the
    `done` gate by itself.
  - `note`: `ref` is the note text; `sha256` is the hash of that text.
- Attach evidence first, then transition to `done` - never the other way
  round.
