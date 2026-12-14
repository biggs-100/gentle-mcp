# require-review-consent
Base: c4f8f52557181017907ca144b0f91bc1c5984f2c
Light: yes

## Requirements (verbatim, from the user)
R1 · "Require review consent to name the exact candidate instead of a bare boolean"

## Done when

## Steps
- [x] T1 · Require review consent to name the exact candidate instead of a bare boolean   R1 · tree:f4847389dc0d37b0d44285006a4c4c6fbe016df1

## History
L1 · "Require review consent to name the exact candidate instead of a bare boolean"
L2 · OFICIO · "review_start consent is an object naming the exact diffSha256; a bare boolean is refused" (porque a boolean can be granted without ever relaying the envelope to the human, while naming the exact diff binds the decision to the reviewed bytes and makes stale consent impossible)
L3 · OFICIO · "the consent refusal returns the typed envelope in the error's structuredContent" (porque over MCP there is no blocking prompt: the envelope is the only artifact the host can put in front of the human, so it must be typed, complete and exact)
