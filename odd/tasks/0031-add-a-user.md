# add-a-user
Base: ccb3d2ba1c9a31f7df72f000d19effdbbcb2164b
Light: yes

## Requirements (verbatim, from the user)
R1 · "Add a user-owned review mode switch with global and clone scopes where any off wins and failures fail closed"

## Done when

## Steps
- [x] T1 · Add a user-owned review mode switch with global and clone scopes where any off wins and failures fail closed   R1 · tree:139a30aacefadef492744f20bdf3a84456f48494

## History
L1 · "Add a user-owned review mode switch with global and clone scopes where any off wins and failures fail closed"
L2 · OFICIO · "review-mode writes (enable/disable) are CLI-only; the MCP review_mode tool is read-only status" (porque gentle-ai reserves reversing a disable to the operator, and an agent-callable enable could undo a standing opt-out unbidden; the CLI is the operator surface in both hosts)
