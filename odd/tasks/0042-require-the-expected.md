# require-the-expected
Base: f2e42c8ee8871d9fa85eeae6ac016dc51cd6b4bd
Light: yes

## Requirements (verbatim, from the user)
R1 · "Require the expected revision on every review mutation"

## Done when

## Steps
- [x] T1 · Require the expected revision on every review mutation   R1 · tree:341589a10c82b365a1f8ac8bd8b70517c8d32518

## History
L1 · "Require the expected revision on every review mutation"
L2 · OFICIO · "expectedRevision is required on every mutating review tool" (porque gentle-ai transitions carry the STATUS-derived expected revision and fail closed on mismatch; an optional CAS that callers may omit is only a suggestion, not an identity)
