# add-review-abandon
Base: 9b776a35553cd216590458bc61d081d4c284189f
Light: yes

## Requirements (verbatim, from the user)
R1 · "Add review abandon and invalidate recovery so stuck reviews can be released without touching approved receipts"

## Done when

## Steps
- [x] T1 · Add review abandon and invalidate recovery so stuck reviews can be released without touching approved receipts   R1 · tree:e90972774af9c6d6408aab5186e18ecfdf3d3b1f

## History
L1 · "Add review abandon and invalidate recovery so stuck reviews can be released without touching approved receipts"
L2 · OFICIO · "an abandoned or invalidated review may be superseded by a new review_start" (porque lineage continuity stays honest: the new review inherits the lineage id of the released attempt, and coverage already only counts acknowledged approved reviews so a released predecessor can never cover a diff)
