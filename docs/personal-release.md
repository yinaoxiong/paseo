# Personal Fork Workflow & Cloud Release Guide

This repository (`yinaoxiong/paseo`) is a public fork of `getpaseo/paseo` with a two-branch layout:

- **`main`**: Clean mirror of upstream `getpaseo/paseo` for Sync Fork and creating clean upstream bugfix PRs.
- **`personal/stable`** (default branch): Single-parent linear stack of personal commits on top of the pinned upstream release tag (`v0.23.2 @ c5fe6c9d1b3555a069217630cb24a47bd1f29877`).

## Local Fast Checks

Run these checks with Node `24.21.0` before pushing:

```bash
npm run personal:check
node --test scripts/ci-workflow.test.mjs
npm run format:check
npm run lint
```

- `history-audit.mjs` verifies that every commit after `officialPersonalBase` is a single-parent commit carrying valid `Private-Feature:` trailers listed in `.planning/PRIVATE_FEATURES.md`.
- `trusted-source.mjs` verifies upstream ancestry and reviewed SHA-256 digests for `packages/app/app.config.js` and `packages/desktop/electron-builder.personal.cjs`.
- `verify-private-wiring.mjs` verifies active product feature bindings, `.github/dependabot.yml` absence, and `private-delta.mjs` export/protocol pairing.

## Cloud CI (`personal-ci.yml`)

Runs automatically on pushes to `personal/stable` and `candidate/**`, pull requests targeting `personal/stable`, and manual dispatch:

- `compliance` (`ubuntu-24.04`, `fetch-depth: 0`): history audit, trusted source, private wiring, format, lint, script tests, workflow contract tests, and workspace typecheck.
- `server-tests-linux` (`ubuntu-24.04`): `@getpaseo/{protocol,client,plugin,builtin-plugins}`, `@getpaseo/cli` (`test:unit`), and `@getpaseo/server` (`test:unit`).
  - Note: `@getpaseo/cli` `test:local` is excluded from the CI gate because upstream `packages/cli/tests/31-schedule.test.ts` expects changing a schedule model to keep the previous `thinkingOptionId`, whereas this fork intentionally clears it (`schedule-thinking`).
- `server-tests-windows` (`windows-latest`): Windows-native runs for `plugin`, `builtin-plugins`, `cli` (`test:unit`), and `server` (`test:unit`), covering Windows ACP path normalization.
- `desktop-tests` (`ubuntu-24.04`, `windows-latest`, `macos-latest`): builds server deps and runs `@getpaseo/desktop` unit tests.
- `app-unit` & `app-browser` (`ubuntu-24.04`, shards `1/2` and `2/2`): runs `packages/app/scripts/run-tests.mjs` inside `packages/app` for unit tests and Playwright Chromium browser suites.

## Cloud Release (`personal-release.yml`)

Triggered manually via `workflow_dispatch` with inputs `mode` (`dry-run` | `publish`, default `dry-run`), `revision`, `upstream_version`, and optional `release_notes`.

### Phase 1 — Unprivileged Build & Multi-OS Verification (Zero Secrets)

All Phase 1 jobs run with read-only permissions (`contents: read`), no `environment`, no `secrets`, and no `id-token: write`:

1. `preflight`: validates inputs, checks history/source/wiring compliance and package version alignment.
2. `build-npm` (`ubuntu-24.04`): packs the five `@yinaoxiong/paseo-*` universal tarballs and `manifest-npm.json`.
3. `verify-npm` (`ubuntu-24.04`, `windows-latest`, `macos-latest`): runs empty-cache cold installation and isolated CLI/daemon/terminal/plugin/SDK-patch smoke tests (`scripts/personal/validate-npm.mjs`) against a local fixture registry on all three operating systems.
4. `build-desktop-windows` (`windows-latest`): builds `Paseo-Setup-<ver>-windows-x64.exe` (NSIS) and Scoop-compatible `Paseo-<ver>-windows-x64.zip` from finalized `win-unpacked` with `node-pty` architecture pruning.
5. `build-desktop-macos` (`macos-latest`): builds native ARM64 `Paseo.app`, signs inside-out with native Apple `codesign --force --sign -`, verifies with `codesign --verify --deep --strict`, and archives `Paseo-<ver>-macos-arm64-adhoc.tar.gz` + `.sha256`.
6. `build-android-unsigned` (`ubuntu-24.04`, Java 21 + Android SDK + Gradle): restores pinned Skia and grammar assets, runs `expo prebuild --platform android --no-install --clean` with `APP_VARIANT=personal`, compiles `arm64-v8a` release APK, and validates package ID, version, single ABI, and disabled profiling.
7. `summary-dry-run`: collects manifests, previews `SHA256SUMS`, and writes a summary table to `$GITHUB_STEP_SUMMARY`.

### Phase 2 — Protected Publish Gate (`mode=publish`)

Runs only when `inputs.mode == 'publish' && github.ref == 'refs/heads/personal/stable' && github.repository == 'yinaoxiong/paseo'` inside the `personal-release` Protected Environment (branch-restricted to `personal/stable` with required reviewer approval):

1. Re-verifies Phase 1 artifact digests and source commit.
2. Decodes `PASEO_ANDROID_KEYSTORE_B64` into a temporary 0600 file, runs `zipalign` + `apksigner sign`, verifies certificate SHA-256 against `scripts/personal/android-signing.json`, and deletes the temporary keystore in `always()`.
3. Publishes the five npm tarballs via OIDC (`id-token: write`, `--provenance --access public --tag personal`), verifies registry readback, and promotes `latest`.
4. Creates GitHub Release `personal/v<upstream>-r<revision>` with all release assets and `SHA256SUMS`.
5. When `SCOOP_BUCKET_TOKEN` is configured, opens a single-file `bucket/paseo.json` PR against `yinaoxiong/scoop-bucket` without auto-merge.
