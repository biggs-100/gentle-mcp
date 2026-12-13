---
name: testing
description: Use when writing, fixing, or deciding what a change tests. Write the failing test first and watch it fail for the right reason, then implement. Attach the test output as evidence on the gentle-mcp task before marking it done.
---

# Testing

A test that never failed proves nothing: it proves the code was already
written. The failing test comes first; the implementation after.

## Procedure

1. Name the behavior that breaks if it fails — the test name says what
   breaks, not which function it calls. One test per behavior.
2. Write the test, run it, and observe RED for the reason you expect
   (missing behavior, not a harness error).
3. Implement the smallest change that reaches GREEN. Do not adjust the
   test to pass; if the test itself was wrong, say so in the report.
4. Test the edge that hurts: empty, one, many, the error path, the
   half-written file, CRLF, permission denied. Defects live there.
5. Domain tests touch no disk, network, or clock — inject deps, use temp
   dirs at the adapter boundary. A test that depends on execution order,
   time, or the network will fail for unrelated reasons.
6. Run the touched package, then the whole suite, then build. Attach the
   output as `file` evidence on the task (write the log into the project
   and attach it) before transitioning to done.

## Verification is proportional

- A passive change (comment, document, rename with no call site) is
  verified by reading the diff; it owes no test.
- A behavior change carries its test: RED observed, suite green.
- Before blaming a red on your change, run the same test on the base.
  A pre-existing failure is named with its output, never hidden or
  converted to a silent skip. A skip without a reason and an unblock
  condition is a lie by omission.
