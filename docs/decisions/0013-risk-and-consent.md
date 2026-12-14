# 0013 - Assess review candidate risk and require consent for risky reviews

## Context

The lite review (ADR 0005) asked every candidate for the same four lens
passes, whether the diff was one README paragraph or a change to an auth
module. That uniformity has a cost: a document-only review paid four
passes for no signal, while a genuinely risky change got no extra
attention beyond the same four. Receipt-driven review systems tier the
candidate first - gentle-ai assesses the risk of a change before deciding
how much review it owes - and the frozen manifest (ADR 0009) already
carries everything a path-level classifier needs: every changed file's
path, size, deletion flag and (now) whether its bytes contain a NUL.

## Decision

- A pure domain module (`src/domain/risk.ts`) classifies the frozen
  manifest into a tier: `passive`, `medium` or `high`. It reads paths and
  manifest facts only - never file contents - and returns the tier
  together with the reasons that drove it.
- Reasons are tokens collected per file and reported sorted and unique:
  `secrets path` (`.env`, secret/credential segments, `.pem`/`.key`/
  `.p12`/`.pfx`), `auth path` (a path-segment word that is auth/security/
  webhook/payment/oauth/session/token, test paths excluded), `workflow file`
  (`.github/`, Dockerfile, Makefile), `config file` (package files,
  tsconfig, yml/yaml/toml/ini/json), `binary file`, `executable script`
  (`.sh`/`.ps1`/`.bat`/`.cmd`/`.exe`), `deleted file`, and `source code`
  as the fallback for a non-document file with no other reason. A segment
  word is matched after stripping a short alphanumeric extension and
  splitting the stem on `-`, `_` and `.`, so `src/auth.ts`, `lib/token.ts`
  and `session-manager.ts` all name auth. `.md`/`.mdx`/`.txt` files are
  passive only when they collected no reason: every rule runs first, so
  `secrets.txt` or `.env.md` is still `secrets path`.
- An empty candidate or an all-passive one is `passive` with no reasons.
  Any of the high reasons (`secrets path`, `auth path`, `workflow file`,
  `binary file`, `executable script`) makes it `high`; every other
  non-passive candidate is `medium`. The tier is deliberately
  re-derivable from the reasons alone: the reasons are the explanation a
  human reads, so a tier that does not follow from them would be an
  unexplained verdict.
- The tier decides the lens plan: `passive` requires none, `medium`
  requires `risk`, `high` requires all four lenses in canonical order.
  `verdictFor` reads the plan from the review (all four for legacy
  reviews), so a passive review seals `approved` with zero findings
  unless a blocker was recorded. (Superseded in part by ADR 0021: the
  tier now decides whether reviewers run, the medium default is one
  focus lens defaulting to `reliability`, and an agent may freeze a
  selected plan with a reason at start.)
- `review_start` assesses the captured candidate before writing
  anything. A medium or high candidate refuses to start unless the
  caller passes `consent: { diffSha256 }` naming the exact assessed
  candidate; the refusal names the tier, the reasons and the full
  envelope. Consent is caller-provided - a host may pre-grant it - and a
  declined or absent consent creates no review at all. ADR 0018 replaced
  the original boolean consent with this target-bound object.
- The tier is part of the evidence chain: the `started` event carries
  `riskTier` as a new canonical field appended after `addressedCount`.
  Old events hash unchanged (undefined fields are omitted), and
  verification requires the stored tier and the started event to agree,
  so downgrading a stored risk breaks the chain at the next transition.
- `review_assess` previews the assessment (tier, reasons, required
  lenses, changed-file count, diff fingerprint) without writing state.

## Alternatives

- Always four lenses: that was the status quo, and it is what this ADR
  replaces - the cost is four passes on every trivial diff, and the
  signal is diluted because nothing distinguishes a doc tweak from an
  auth change.
- Consent through a separate tool or stored flag: rejected - it adds
  state for the same decision. A parameter on `review_start` (with
  `review_assess` as its read-only preview) keeps consent where the
  review is created and leaves nothing to clean up when it is declined.
- Content scanning or a CWE catalog: deferred - it needs to read file
  bytes, opens a much larger false-positive surface, and the manifest
  path shape already catches the classes that matter most (secrets,
  auth, workflows, binaries, executables).

## Consequences

- A document-only candidate starts and closes without lens ceremony: seal
  with zero findings, approved, acknowledge.
- Consent is a caller-supplied boolean: the server cannot prove a human
  granted it, exactly as the review's lens attestation is a claim. A host
  that pre-grants consent is documented behavior, not a bypass.
- Because the tier lives in the evidence chain, a stored risk downgraded
  after the fact is detected rather than silently reducing the lens plan.
  Risk always travels with its evidence chain: an empty chain beside a
  stored tier fails verification instead of being rebuilt.
- Legacy reviews (no stored risk) keep the old contract: all four lenses
  required, and their started events carry no tier.
- A binary flag on frozen files is manifest metadata, not a citation
  rule and not part of manifest identity: findings still cite paths and
  lines. Seal and correction compare stored and recaptured manifests
  through a canonical projection of `{path, sha256, size, lineCount,
  deleted}` only (deleted normalized to a boolean), so a review persisted
  by an older build that never wrote `binary` still seals, and still
  corrects, when the bytes did not move. Including the flag would report a
  change that did not happen: an older entry lacks it while a recapture of
  the same bytes sets it.
- The lens union and its per-tier plan are declared once, in `risk.ts`.
  `review.ts` aliases the type (`ReviewLens = RiskLens`) and keeps a
  runtime copy of the plan only because the src-level tests execute
  `review.ts` directly as TypeScript, where Node's type stripping erases a
  type-only import but cannot resolve a value import of `./risk.js`; a
  domain test asserts both plans agree.

## Enforcement

- `tests/domain/risk.test.ts` pins each reason class, the passive cases
  (empty, markdown-only), canonical reason ordering, the lens plan per
  tier, and the invariant that the tier is re-derivable from the reasons.
- `tests/domain/review.test.ts` pins normalized risk storage, the passive/
  medium/high seal rules, legacy fallback, the started-event tier and its
  tamper detection, and shape rejection of a mismatched lens plan or
  unsorted reasons.
- `tests/mcp/server.test.ts` pins `review_assess` previews, the consent
  refusal (with no review created) and consent-granted start, and a
  passive diff sealing approved with no findings.
- `tests/setup/cli.test.ts` pins the persistence parser rejecting a bad
  risk object and a non-boolean binary flag.
