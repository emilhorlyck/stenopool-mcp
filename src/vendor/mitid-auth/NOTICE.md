# Adapted from Casperjuel/aula-mcp

Copied from `packages/aula-auth/src` at
https://github.com/Casperjuel/aula-mcp/tree/8f9787221f933fbbc395f384228317639602caad
(MIT, see `LICENSE` here).

Only the generic MitID / NemLog-in / HTTP pieces are here. The service-specific
ends (OAuth, UniLogin broker, token store) are replaced by `src/stenopool-login.ts`.

Changed from upstream: the folder, `aula-saml-flow.ts` and the `Aula*` classes are
renamed (`HttpClient`, `HttpResponse`, `HttpClientOptions`, `CookieJar`, `CookieJarOptions`,
`AuthError`, `SamlError`), comments and test fixtures no longer refer to Aula, the
`aula-authorization` header is no longer redacted (Stenopool doesn't send it),
and the default log prefix is `mitid-auth`. The logic is unchanged, so port
upstream MitID fixes by hand and keep these renames.
