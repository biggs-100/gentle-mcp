# Publishing releases with trusted publishing (OIDC)

npm is retiring direct publishing with long-lived bypass-2FA tokens:
from January 2027 such tokens can only stage packages for human
approval. Releases of this package therefore publish from GitHub
Actions through trusted publishing, which needs no stored npm token:
GitHub presents a short-lived OIDC identity and npm verifies it
against the configuration below.

## One-time setup on npmjs.com (package owner, in the browser)

1. Sign in to [npmjs.com](https://www.npmjs.com) as the package owner.
2. Open the `gentle-mcp-server` package page → **Settings** →
   **Trusted Publisher**.
3. Choose **GitHub Actions** and fill in:
   - **Organization or user:** `biggs-100`
   - **Repository:** `gentle-mcp`
   - **Workflow filename:** `publish.yml`
   - **Environment:** leave blank (the workflow declares no environment)
4. Under **Allowed actions**, explicitly enable direct publishing
   (`npm publish`). Configurations created after 2026-09-03 default to
   stage-only (`npm stage publish`), which this workflow does not run —
   without the publish action enabled, the first release is refused.
5. Save, then run a release **within two days**: an unvalidated trusted
   publisher configuration expires 48 hours after creation. If it
   expired, repeat this setup before releasing.
6. Also under **Access Tokens**, revoke the temporary
   bypass-2FA token used for the manual 1.0.0 publish (`gentle-mcp-publish`).

`package.json` carries the matching `repository` field
(`git+https://github.com/biggs-100/gentle-mcp.git`): npm's provenance
check requires it to match the GitHub repository exactly.

## Cutting a release

1. Bump `version` in `package.json` (and sync `package-lock.json` with
   `npm install --package-lock-only`), plugin version in
   `plugins/claude-code/.claude-plugin/plugin.json`, and both versions
   in `.claude-plugin/marketplace.json`. `npm test` pins the sync.
2. Commit, then tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.
   The workflow refuses to publish when the tag does not match
   `package.json`.
3. The tag push runs `.github/workflows/publish.yml`, which installs,
   builds and tests the package (including the committed-bundle
   freshness guard), then runs
   `npm publish --provenance --access public` with an OIDC identity
   instead of any token.
4. Verify with `npm view gentle-mcp-server version` once the run is green.

Manual runs (`workflow_dispatch`) also publish — use them only for a
version that exists in `package.json` but has no tag yet; npm rejects
republishing an existing version.

## Why not a stored token?

A long-lived publish token is a standing credential: anyone who leaks
it can publish as the maintainer. Trusted publishing replaces it with
a per-run, repository-bound identity, which is also the only automated
path npm keeps supporting after the bypass-token deprecation.
