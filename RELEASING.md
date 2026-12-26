# Releasing

Releases are published by [`.github/workflows/release.yml`](.github/workflows/release.yml) when you push a version tag. No tokens are stored anywhere: npm and the VS Code Marketplace each trust that workflow file through GitHub's OIDC token ("trusted publishing").

`main` only accepts commits whose CI checks pass, so a release goes through a pull request: bump the version and changelog on a branch, merge it, then tag the merge commit. Only repository admins can push `cli-v*` and `vscode-v*` tags.

## CLI (npm package `sitemedic`)

```bash
git switch -c release-cli-0.1.2
cd cli && npm version patch --no-git-tag-version && cd ..   # or minor / major; updates package.json and the lockfile
# In cli/CHANGELOG.md, rename "## Unreleased" to "## 0.1.2 — <date>" (and start a new Unreleased section when needed).
git commit -am "cli: release 0.1.2"
git push -u origin release-cli-0.1.2
gh pr create --fill && gh pr checks --watch && gh pr merge --merge   # waits for CI, then merges

git switch main && git pull
git tag -a cli-v0.1.2 -m "sitemedic CLI 0.1.2"      # must match the version in cli/package.json
git push origin cli-v0.1.2
```

The job checks that the tag matches `cli/package.json`, runs the build and the full test suite, then runs `npm publish`. npm attaches a provenance record that links the release to this commit and workflow run. A GitHub Release is then created with the changelog section as its notes.

## VS Code extension (`subhojeet.sitemedic-vscode`)

The same steps in `vscode/`, with `vscode/CHANGELOG.md` and a `vscode-v0.1.2` tag. The job builds, runs the unit tests, packages the `.vsix`, publishes it with `vsce publish --oidc`, and attaches the `.vsix` to the GitHub Release. The Marketplace verifies new versions for a few minutes before they install, and shows `CHANGELOG.md` on its Changelog tab.

## GitHub Action

Users pin the action to a CLI tag (`subhojeetchatterjee/sitemedic/cli@cli-v0.1.2`). From `cli-v0.1.2` on, the action runs the `sitemedic` version in `cli/package.json` at that tag, so each CLI release is also an action release.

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

- **Tag does not match package.json**: delete the tag (`git push origin :refs/tags/cli-v0.1.2`; admins only), fix the version, tag again.
- **Publish worked but the GitHub Release is missing**: re-run the failed job from the Actions tab; it updates an existing release instead of failing.
- **npm `ENEEDAUTH` / 404, or Marketplace 401**: the trust settings above don't match this repo or workflow filename exactly.
- **Version already exists**: npm and the Marketplace never accept the same version twice; bump the version.
