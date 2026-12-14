# 0019 - Delivery gate taxonomy: five named gates, one coverage check

## Context

ADR 0015 added `gate` as a thin CLI over coverage, but it answered as one
anonymous check: a hook could not say which delivery moment it guards, and
its output never named one. gentle-ai already models the delivery lifecycle
as five named gates - `post-apply`, `pre-commit`, `pre-push`, `pre-pr` and
`release` (`internal/reviewtransaction/gate.go`) - because a hook, a CI job
and a release script ask the same question at different moments and need to
recognize themselves in the answer and in the logs.

Naming the gate is not only cosmetic: the gates differ in what they compare
against. `pre-push`, `pre-pr` and `release` run after the change is
committed and judge it against a long-lived ref (the branch they deliver
onto). `post-apply` and `pre-commit` judge the working tree against its own
tip (`HEAD`).

## Decision

- Add `--gate <name>` to the `gate` verb. Valid names are exactly
  `post-apply`, `pre-commit`, `pre-push`, `pre-pr` and `release`; any other
  value (including empty) is a usage error (exit 2). The default is
  `pre-commit`, which keeps today's behavior: no base means `HEAD`.
- Base policy:
  - `pre-push`, `pre-pr` and `release` require `--base`. Without it the
    gate exits 2 with `gate <name> requires --base <ref>`.
  - `post-apply` and `pre-commit` keep `--base` optional.
  - The reason is the diff being judged: the first three run after the
    change is committed, so a bare gate would capture an empty diff against
    `HEAD` and block work that was already approved; the last two run while
    the change is still the working tree, where `HEAD` is exactly the base
    that makes the diff meaningful.
- The gate name is part of the answer: human lines are prefixed with
  `gate <name>: ` (keeping the existing texts), and `--json` adds
  `gate: "<name>"` beside the unchanged coverage object.
- Exit codes do not change: `0` covered or disabled, `1` not covered, `2`
  usage or environment error.

## Alternatives

- One anonymous gate (ADR 0015's shape): rejected. A hook log that says
  `not covered` does not say which delivery step was blocked, and the base
  policy cannot be enforced without knowing the moment.
- Requiring `--base` everywhere: rejected. For `post-apply` and
  `pre-commit` the working tree's own tip is the natural base, and forcing a
  ref would make the common hook verbose for no gain.
- Defaulting the base per gate (e.g. `origin/main` for `pre-push`):
  rejected. The tool would guess the branch the human delivers onto; a wrong
  guess silently captures the wrong diff. The base stays explicit.

## Consequences

- Hooks and CI can read the gate name in the output and branch on it, and
  the base policy fails closed before any diff is captured.
- Gates inform and never authorize delivery: `0` means an approved receipt
  covers this diff, not that pushing, opening a PR, merging or releasing is
  authorized. The human decides delivery; review approval never authorizes
  it.
- Hooks are NOT installed automatically. Writing into `.git/hooks` mutates a
  repository outside the project state, needs its own consent flow, and a
  silently installed hook is one the user cannot reason about. The README
  documents the `pre-commit` and `pre-push` examples with the right
  `--gate` names; the human installs them.

## Enforcement

- `tests/setup/cli.test.ts` pins: the default gate prints `gate pre-commit`,
  an explicit `--gate post-apply` prints its name, `pre-push`/`pre-pr`/
  `release` without `--base` exit 2 naming the gate while a real
  `--base` runs coverage and prints it, an invalid name exits 2, `--json`
  carries the gate name, and disabled mode prints
  `gate <name>: disabled/unmanaged` and exits 0.
