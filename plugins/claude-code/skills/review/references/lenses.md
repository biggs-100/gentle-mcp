# Review lenses

One short checklist per lens. Run a separate capture pass per lens, and
capture at least one finding per lens before sealing — a clean lens still
gets a finding saying so.

## risk

- What can break if this ships as-is: data loss, security exposure,
  irreversible side effects, surprising cost.
- Boundaries touched for the first time, new external inputs, new persisted
  state.
- Anything that would be hard or impossible to undo after merge.

## readability

- Can the next reader tell what changed and why without archaeology?
- Names, structure and comments match the surrounding code's conventions.
- Dead code, commented-out blocks, or mystery flags left behind.

## reliability

- Error paths: what happens on failure, timeout, partial write, empty input?
- Concurrent or repeated runs: idempotent where it must be, loud where it
  must not silently succeed.
- Tests actually cover the new behavior, including the failure edge.

## resilience

- Degradation: when a dependency or input is unavailable, does the change
  fail safe, retry boundedly, or cascade?
- Limits and caps on unbounded work (loops, retries, file sizes, memory).
- Observability: would we notice, from logs or state, that this broke?
