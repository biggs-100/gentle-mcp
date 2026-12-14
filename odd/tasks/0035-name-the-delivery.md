# name-the-delivery
Base: b2980feaac3dfaf1940f98d72d75de0040e4a695
Light: yes

## Requirements (verbatim, from the user)
R1 · "Name the delivery gate on the gate verb so hooks and CI ask the right question"

## Done when

## Steps
- [x] T1 · Name the delivery gate on the gate verb so hooks and CI ask the right question   R1 · tree:071f87d412aea35a93c10436802c2c0b10bcd559

## History
L1 · "Name the delivery gate on the gate verb so hooks and CI ask the right question"
L2 · OFICIO · "pre-push, pre-pr and release require --base while post-apply and pre-commit default to HEAD" (porque the first three compare against a long-lived ref and a bare gate after committing would capture an empty diff and block approved work, while the last two judge the working tree against its own tip)
