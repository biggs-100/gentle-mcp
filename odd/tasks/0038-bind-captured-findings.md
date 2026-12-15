# bind-captured-findings
Base: b0bcd7818268d76cc2f79ebc9ed903cc66aba12b
Light: yes

## Requirements (verbatim, from the user)
R1 · "Bind captured findings to frozen artifact subjects re-verified at admission"

## Done when

## Steps
- [x] T1 · Bind captured findings to frozen artifact subjects re-verified at admission   R1 · tree:9a275a0ca6fe2b404e7affd9aa5403aec75b153f

## History
L1 · "Bind captured findings to frozen artifact subjects re-verified at admission"
L2 · OFICIO · "the server computes artifact digests at admission instead of the caller" (porque gentle-ai's facade contract makes the host a relay of opaque bytes while the provider admits; here the MCP server is the provider, so admission recomputes the canonical digest over the frozen subject and the finding payload)
L3 · OFICIO · "a finding cannot be refuted by the identity that captured it" (porque gentle-ai separates the refuter role from the capturing lens; self-refutation is no refutation, so independence is enforced at capture time, not by convention)
