# Releasing

Releases are published by [`.github/workflows/release.yml`](.github/workflows/release.yml) when you push a version tag. No tokens are stored anywhere: npm and the VS Code Marketplace each trust that workflow file through GitHub's OIDC token ("trusted publishing").

## CLI (npm package `sitemedic`)

```bash
cd cli
npm version patch --no-git-tag-version     # or minor / major; updates package.json and the lockfile
git commit -am "cli: release 0.1.1"
git tag cli-v0.1.1                         # must match the version in cli/package.json
git push origin main cli-v0.1.1
```

The job checks that the tag matches `cli/package.json`, runs the build and the full test suite, then runs `npm publish`. npm attaches a provenance record that links the release to this commit and workflow run.

## VS Code extension (`subhojeet.sitemedic-vscode`)

```bash
cd vscode
npm version patch --no-git-tag-version
git commit -am "vscode: release 0.1.1"
git tag vscode-v0.1.1                      # must match the version in vscode/package.json
git push origin main vscode-v0.1.1
```

The job builds, runs the unit tests, packages the `.vsix`, publishes it with `vsce publish --oidc`, and keeps the `.vsix` as a run artifact. The Marketplace verifies new versions for a few minutes before they install.

## One-time setup (already done if releases work)

Both registries must trust this exact workflow. Renaming `release.yml` breaks publishing until you update these.

**npm**: npmjs.com → `sitemedic` → Settings → Trusted Publisher → GitHub Actions:

| Field | Value |
|---|---|
| Organization or user | `subhojeetchatterjee` |
| Repository | `sitemedic` |
| Workflow filename | `release.yml` |
| Environment | (leave empty) |

A new trusted publisher must be used for a successful publish within 2 days. After the first release through it works, you can turn on **Settings → Publishing access → Require two-factor authentication and disallow tokens** so that only this workflow (or you, with 2FA) can publish.

**VS Code Marketplace**: marketplace.visualstudio.com/manage → publisher `subhojeet` → Trusted Publishing → Create:

| Field | Value |
|---|---|
| Policy name | `github-release` |
| Repository owner | `subhojeetchatterjee` |
| Repository | `sitemedic` |
| Workflow | `release.yml` |
| Environment | (leave empty) |

## If a release fails

- **Tag does not match package.json**: delete the tag (`git push origin :refs/tags/cli-v0.1.1`), fix the version, tag again.
- **npm `ENEEDAUTH` / 404, or Marketplace 401**: the trust settings above don't match this repo or workflow filename exactly.
- **Version already exists**: npm and the Marketplace never accept the same version twice; bump the version.
