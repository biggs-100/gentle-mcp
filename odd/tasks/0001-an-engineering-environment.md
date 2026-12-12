# an-engineering-environment

## Requirements (verbatim, from the user)
R1 · "An engineering environment like gentle-ai - memory, workflow, and evidence - built MCP-first for Claude Code and OpenCode from day one."

## Done when
- v1 usable on both hosts: setup works on Claude Code and OpenCode, memory via registered Engram, workflow tasks with verifiable evidence, server-side lite review, and MCP-served skills, with green skill-triggering evals

## Steps
- [x] T1 · Slice 0 spike: minimal MCP server plus Claude/OpenCode plugins prove registration and always-on injection   R1 · route:delegated/odachi-worker · skills:tests,arch-project · tree:eb940ab8d53bc14376cdb855b3ff86d348dc4668
- [x] T2 · Slice 1 core: project state, project_init/setup_status tools, idempotent setup CLI for Claude and OpenCode   R1 · route:delegated/odachi-worker · skills:tests,arch-project · tree:c985e7d3902f1f47ee1a96fcf090487d564c0df9
- [x] T3 · Slice 2 workflow: task tools with evidence-gated state machine and workflow skill for both hosts   R1 · route:delegated/odachi-worker · skills:tests,arch-project · tree:692ec320361c3d042412670e270ae250fe13d8d0
- [x] T4 · Slice 3 skills: serve skill catalog over MCP resources/tools and inject open-task context at SessionStart   R1 · route:delegated/odachi-worker · skills:tests,arch-project · tree:4eeee787f2a193eab469e7388abf2a1c13e4f69c
- [x] T5 · Slice 4 review: server-side lite review with diff capture, four lenses, deterministic verdict and ack   R1 · route:delegated/odachi-worker · skills:tests,arch-project · tree:b5027bca6932a627efdc98a267925dac7f8f7bed
- [x] T6 · Slice 5 release: register Engram in setup, skill-triggering evals, and npm/marketplace distribution v1   R1 · route:delegated/odachi-worker · skills:tests,arch-project · tree:12e378a7541a9386695b6986645825872287a6bb

## History
L1 · "An engineering environment like gentle-ai - memory, workflow, and evidence - built MCP-first for Claude Code and OpenCode from day one."
