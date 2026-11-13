# Vendored from Casperjuel/aula-mcp

Copied unchanged from `packages/aula-auth/src` at
https://github.com/Casperjuel/aula-mcp/tree/8f9787221f933fbbc395f384228317639602caad
(MIT, see `LICENSE` here).

Only the generic MitID / NemLog-in / HTTP pieces are here. The Aula-specific
ends (OAuth, UniLogin broker, token store) are replaced by `src/minsp-login.ts`.
Keep these files unmodified so they diff cleanly against upstream when MitID
changes; the `Aula*` names are upstream's, not ours.
