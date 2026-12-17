# make-uninstall-component
Base: 82db47dbb40330d31f54dbef50b2ae9e5dca701d
Mirror: odd/make-uninstall-component/tasks
Light: yes

## Requirements (verbatim, from the user)
R1 · "Make uninstall component-aware and keep the ownership ledger across partial selections"

## Done when

## Steps
- [x] T1 · Make uninstall component-aware and keep the ownership ledger across partial selections   R1 · S1 · tree:e6c175efc23840eb67b8dad5043ba62d309a18e7

## History
L1 · "Make uninstall component-aware and keep the ownership ledger across partial selections"
L2 · OFICIO · "Record two reliability WARNINGs as follow-ups instead of a second correction round: per-file catalog drift can orphan one ledgered file inside an installed component (setup.ts:1366), and the component-uninstall state save overwrites a concurrent same-host change from its pre-lock snapshot (setup.ts:1424); the full-uninstall dry-run ledgerWouldRemove field also lacks a test (setup.ts:1597)" (porque The method permits at most one scoped correction per immutable candidate and this corrected tree is already that candidate; a WARNING earns no round, so the honest move is to record them for a later step)
