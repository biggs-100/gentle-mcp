# derive-the-correction
Base: a75e8c1eb6e9c7767a22c59f3544241af5420674
Light: yes

## Requirements (verbatim, from the user)
R1 · "Derive the correction budget from original changed lines and freeze it at start"

## Done when

## Steps
- [x] T1 · Derive the correction budget from original changed lines and freeze it at start   R1 · tree:2e861cc87370a37cca04ae64e184b0c7fa871b20

## History
L1 · "Derive the correction budget from original changed lines and freeze it at start"
L2 · OFICIO · "the correction budget uses the floor_two formula over original changed lines instead of the fixed cap" (porque gentle-ai derives the budget from the authored candidate (half its changed lines, rounded up, capped at 200, never below two for a positive candidate) so small candidates cannot be rewritten wholesale and large ones are not strangled)
L3 · OFICIO · "correction actual lines are measured between the correction-start blob snapshot and the validated files" (porque git blobs are the content-addressed store our manifest lacks: snapshotting cited files at correction start makes the actual fix size exactly measurable with git diff --numstat at validation)
