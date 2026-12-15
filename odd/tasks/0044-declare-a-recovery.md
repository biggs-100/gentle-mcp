# declare-a-recovery
Base: 6089b1f14df631726d264f117465ce342f85f973
Light: yes

## Requirements (verbatim, from the user)
R1 · "Declare a recovery disposition when a review supersedes another"

## Done when

## Steps
- [x] T1 · Declare a recovery disposition when a review supersedes another   R1 · tree:b6587a48dc3e5f268c603c38c521a06d4d1c6d9a

## History
L1 · "Declare a recovery disposition when a review supersedes another"
L2 · OFICIO · "a superseding review_start must declare its recovery disposition, reason and actor" (porque gentle-ai freezes recovery provenance (predecessor, revision, disposition, reason, actor) into the successor authority, and a supersession without a declared disposition cannot be audited after the fact)
L3 · OFICIO · "only scope_changed recovery may preserve consumed correction accounting, and a consumed attempt blocks the successor correction round" (porque gentle-ai caps correction attempts at one per lineage: preserving the predecessor's consumed attempt is what stops two generations from each spending a full correction budget)
