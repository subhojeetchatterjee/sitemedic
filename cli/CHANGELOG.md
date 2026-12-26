# Changelog

All notable changes to the `sitemedic` npm package. Versions follow [semantic versioning](https://semver.org/). Releases are tagged `cli-v<version>`.

## 0.2.0 — 2026-12-26

- Go, Rust and Java: detects compiler errors (Go, rustc, javac, also through Maven and Gradle), test failures (`go test`, `cargo test`, JUnit through Maven Surefire and Gradle), panics and exceptions, and lint errors (`go vet`, golangci-lint, clippy), with project-relative locations. Java stack frames are mapped to the source files in the project.
- Missing Go modules and Rust crates are reported as missing dependencies. A missing `go.sum` entry for a module that `go.mod` already requires gets a built-in fix (`go get module@version`); otherwise the model can propose `go get` or `cargo add`.
- `go.sum`, `Cargo.lock`, `vendor/` and `target/` are never edited by a fix.
- `doctor` checks for `go` and `cargo` in projects that use them, and now asks for Node 20 or newer (it still said 18.17).

## 0.1.2 — 2026-12-26

- Requires Node.js 20 or newer (Node 18 no longer gets security updates).
- GitHub Action: runs the `sitemedic` version that matches the tag you pin (for example `@cli-v0.1.2` runs 0.1.2), instead of the newest one. Set `version:` to override.

## 0.1.1 — 2026-12-24

- First release published from GitHub Actions with npm trusted publishing; the package now carries a provenance record. No code changes since 0.1.0.

## 0.1.0 — 2026-12-24

First release.

- `sitemedic run` and `sitemedic watch` wrap your test command or dev server, spot failures as they happen (port conflicts, missing modules, TypeScript, Jest/Vitest/Mocha, pytest, unittest, ESLint, ruff, mypy, bundlers, uncaught errors) and diagnose them with Gemini, Claude or a local Ollama model.
- Every fix is shown first as a diff, applied only with your yes, backed up, verified by re-running the command, and can be undone with `sitemedic undo`.
- Deterministic fixes without a model for port conflicts and declared-but-uninstalled dependencies.
- Spending cap per incident, project memory in `SITEMEDIC.md`, incident history and reports under `.sitemedic/`.
- `sitemedic ci` and a GitHub Action that post the proposed fix as suggestions on the pull request and never commit.
- `--ide` protocol for editor integrations (used by the VS Code extension).
