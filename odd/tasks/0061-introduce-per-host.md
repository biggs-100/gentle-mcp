# introduce-per-host
Base: 0ccf501b77714930c5487e1bb4604afadc1d8a46
Mirror: odd/introduce-per-host/tasks
Light: yes

## Requirements (verbatim, from the user)
R1 · "Introduce per-host adapters with capability manifests for the supported hosts"

## Done when

## Steps
- [x] T1 · Introduce per-host adapters with capability manifests for the supported hosts   R1 · S1 · tree:31354966732fac1577d5f72d253fb4ef7ba5fc9f

## History
L1 · "Introduce per-host adapters with capability manifests for the supported hosts"
L2 · One resilience SUGGESTION standing at close: ADR 0043's registration enumeration omits two closed host lists — src/cli.ts:219 requireHost and src/server/skills.ts:164 context setups list — derive both from HOST_ADAPTERS keys or enumerate them on next touch
