# Release

## Versioning & Stability Convention

- **Stable Releases**: Only `X.Y.0` versions (e.g. `1.0.0`, `1.1.0`, `1.2.0`, `1.3.0`, `1.4.0`, `1.5.0`) are designated as **stable** production releases.
- **Beta / Pre-releases**: All minor/patch versions (`X.Y.Z` where `Z > 0`, e.g. `1.5.1`, `1.5.2`, `1.5.3`, etc.) are designated as **beta / pre-release** versions.
- Whenever releasing or editing any `X.Y.Z` (`Z > 0`) tag on GitHub, always ensure it is marked as a pre-release:
  ```bash
  gh release edit v<version> --prerelease
  ```

## Before tagging a release

1. **Merge branches into `main` first**:
   Always merge feature/fix branches into `main` before tagging. Releases and documentation builds depend on commits being present on the `main` branch.

2. **Run full local quality gates**: every step of [Quality Gates](../AGENTS.md#quality-gates-before-every-commit), including `pnpm foliate:check`, Android clippy and `pnpm e2e`.

3. **Bump version in all 5 files**:
   - `package.json` — `version` field
   - `src-tauri/Cargo.toml` — `version` field
   - `src-tauri/tauri.conf.json` — `version` field
   - `src-tauri/crates/theorem-sync-core/Cargo.toml` — `version` field
   - `src-tauri/crates/theorem-core/Cargo.toml` — `version` field

4. **Update `CHANGELOG.md`** with the new version, release date, and detailed change entries.

5. **Regenerate icons** from `public/favicon.svg` (the source used by CI):
   ```bash
   pnpm tauri icon public/favicon.svg
   ```

6. **Landing page automated rebuild hook**:
   - Theorem landing page (`theorem-landing`) auto-rebuilds via `.github/workflows/notify-landing.yml` upon release publication using repository secret `CLOUDFLARE_DEPLOY_HOOK_URL`.
   - The landing build parses `CHANGELOG.md` directly from `main` and updates `https://theorem.fundaments.work/changelog/`.

7. **Tag and push**:
   ```bash
   git tag v<version>
   git push origin v<version>
   ```
   CI (`release.yml`) triggers on tags matching `v[0-9]+.*`, builds all targets (Linux, macOS Intel & Apple Silicon, Windows, Android), signs artifacts, and publishes to GitHub Releases.
   If the release is a minor/patch version (`X.Y.Z` where `Z > 0`), mark it as a pre-release in GitHub:
   ```bash
   gh release edit v<version> --prerelease
   ```

## Release CI troubleshooting

For a new release, the workflow creates a draft and publishes that draft by its
release ID after the platform jobs succeed. It refuses to start if any published
release or draft already uses the tag. A failed run can therefore leave a draft
that blocks a fresh run: inspect the draft and run history, preserve any needed
assets, and agree on a recovery procedure before deleting or modifying anything.
Do not rerun against a published tag to replace assets: `publish-release` verifies
uploaded platform assets (`assertReleaseAssets`) and deterministically builds
`latest.json` from uploaded `.sig` files (`buildUpdaterManifest`) before clearing
draft status, while manual asset replacement outside the workflow lacks an
automated recovery flow.
Tag-triggered workflows run the workflow definition at the tagged revision. Old
tags do not acquire this guard merely because it is added to `main`; do not push
or rerun an old tag as a recovery shortcut. A manual dispatch must use a reviewed
workflow revision that includes the guard.

The 1.6.1 rebuild exposed why this matters: the public desktop assets are older
than the tagged fix even though the rebuild reported success. Do not assume that
the public assets match the tag, or that a deleted draft can be recovered. Keep
the existing release untouched until a replacement is separately approved.

**Android builds fail intermittently with a Maven Central `403` or `429`** (seen on 1.5.9, 1.6.3 and 1.6.4):
```
Could not GET 'https://repo.maven.apache.org/maven2/org/jetbrains/kotlin/kotlin-stdlib/...'
Received status code 403 from server: Forbidden
> A problem occurred configuring project ':buildSrc'
```
This is Gradle hitting Maven Central's shared-IP rate limit — a network/upstream issue, **not** a code defect. CodeQL Android and release builds load `.github/gradle/maven-central-mirror.gradle`, which rewrites Maven Central URLs to Google's official mirror (`https://maven-central.storage-download.googleapis.com/maven2/`) and raises Gradle's repository retry policy. If a run still fails after exhausting retries, re-run the failed job:
```bash
gh run rerun <run-id> --failed
```
Do not "fix" this in the Rust code. To confirm the Rust side is genuinely healthy for Android before re-running:
```bash
cd src-tauri && cargo clippy --target aarch64-linux-android
```
Notes for debugging: Android logs are only downloadable **after** the whole run completes (`gh run view --job <id> --log-failed`), and the real Gradle cause sits *above* the verbose `Io(...)` wrapper error — search the log for `What went wrong`. Job IDs via `gh run view <run-id> --json jobs --jq '.jobs[].databaseId'`. Android takes ~20 min; Windows is usually the long pole.

## Android adaptive icon

The Android icon files in `src-tauri/gen/android/` are normally
auto-generated by `tauri android init` with Tauri defaults and then
ignored by `.gitignore`. Our customizations to these files must be
committed via the gitignore exceptions at `.gitignore:46-57`.

After running `tauri android init --ci`, CI regenerates these files
from the template. The `pnpm tauri icon public/favicon.svg` command
regenerates platform PNGs but does NOT regenerate the vector drawables
in `drawable-v24/`. These XML files are our permanent customization.


## Screenshot assets

Before publication, refresh and visually review the screenshots with the private
`fundaments-agent-harness` workflow in `Screenshots/README.md`. Its capture script
uses isolated demo data; its export script updates this repo and
`theorem-landing` locally. It does not deploy either repository.

`Screenshots/README.md` is the placement guide and contact-sheet index.
`Screenshots/manifest.json` records the app revision, viewport sizes, public book
editions, feed URLs and dictionary attribution. Phone assets are responsive
browser captures; use native device captures for system bars or native dialogs.
Keep source captures and the full-resolution ZIP in harness state rather than
committing duplicate archives or book files.

Automatic CI runs on pushes and pull requests to `main`; manual CI remains
available for maintainer-designated release branches before integration. The
maintainer approved retiring `1.6.1`; the release tag remains. The rebuilt
desktop assets were not confirmed on the public release. Dependabot version PRs now target `main`. Publishing
still requires the maintainer’s approval of the release/tag step.

## Workflow selection and shared builds

`scripts/ci-changes.sh` selects web, Rust, Android and workflow checks by changed paths.
A main push compares against the last successful main CI run rather than the
immediately preceding commit: cancelling an older run cannot drop its unchecked
changes. PRs compare against their base; manual runs, an unavailable baseline or
an API failure select every gate. Documentation-only changes skip build jobs.
Run `node --test scripts/ci-changes.test.mjs scripts/ci-result.test.cjs scripts/release-tag.test.mjs scripts/release-target.test.cjs scripts/check-release-assets.test.mjs e2e/lib/specs.test.mjs e2e/lib/webdriver.test.mjs` to verify
selection, required-check results, existing release detection, unavailable
baselines, release-tag checkout, prerelease classification and request timeouts.
A selected workflow-check job runs these selection tests and pinned actionlint
and ShellCheck when workflows, local actions or the selector change.
Local actionlint validation must have ShellCheck on PATH (or pass its path with
`-shellcheck`) to match the hosted check. Validate locally with
`actionlint` (v1.7.12) or `go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12`.

The web job uploads one verified `dist` artifact. The Rust job restores it for
all-feature linting without building a runnable E2E executable. Windows import
regressions restore the same artifact and install frozen frontend dependencies:
Tauri bundles PDF.js resources directly from `node_modules` even for Rust unit
tests, so restoring `dist` alone is insufficient. The Rust formatting step uses
Cargo's `--check` option, matching the local gate and including path dependencies.
GitHub has no
native E2E job, nightly schedule or manual E2E mode. Frontend-only changes do
not trigger native E2E builds. Fast Node helper tests still protect workflow
selection and the local E2E tooling. Run the complete native suite locally on
the exact release commit before tagging; see `docs/testing-e2e.md`.

Windows test executables need the Common Controls v6 activation manifest before
the loader can resolve Tauri's native dialog imports. In the locked dependency
chain, `tauri-build` 2.7.2 calls `tauri-winres` 0.3.6's `compile()`, which calls
`embed-resource` 3.0.11's `compile()`. When a crate has an application binary,
that function emits `cargo:rustc-link-arg-bins`, excluding the library unit-test
harness. The resulting test executable exits with `0xc0000139` before running
tests. `src-tauri/build.rs` therefore disables only Tauri's own manifest resource
and passes `/MANIFEST:EMBED` and `/MANIFESTINPUT` to every artifact in Windows
MSVC builds (the shipped Windows toolchain).
`src-tauri/windows-app-manifest.xml` preserves Tauri's default Common Controls
dependency; icons and version resources still come from Tauri. This follows the
[Tauri maintainer's workaround](https://github.com/tauri-apps/tauri/issues/13419).
The hosted native import tests verify executable startup and queue/ingestion/
archive behavior; Linux gates cannot validate the Windows loader.

The release workflow shares frontend preparation and restoration actions.
There is no release dry-run workflow.
One Linux job checks the Foliate runtime, builds/verifies the frontend, generates
platform icons, and uploads both. All native platform jobs restore that artifact
and use `src-tauri/tauri.ci.conf.json` to bypass the already completed frontend
hook. Normal local builds retain `pnpm build`. Native jobs install frozen
frontend dependencies for the Tauri CLI and bundled resources. Release jobs do
not restore or save Cargo/pnpm caches: signed release builds use fresh dependencies
and do not populate the default branch cache with a dispatched tag checkout.
Routine CI retains its caches. This follows the
[CodeQL cache-poisoning guidance](https://codeql.github.com/codeql-query-help/actions/actions-cache-poisoning-direct-cache/).
The Vite production build has no target-platform conditional, so these assets
are shared across platforms.

Release runs resolve the requested tag to an immutable commit, use
that revision for release notes and every platform build, and serialize attempts
for the same tag without cancelling signing/uploads. Only `X.Y.0` without a
suffix is stable; all patch releases are prereleases. A requested tag must resolve
to a commit already on `origin/main` before any tagged source is built. Each
desktop build disables parallel per-job updater uploads
(`uploadUpdaterJson: false`) and checks every installer/signature pattern through
`scripts/check-release-assets.sh`; the Android job verifies all split APKs and
`.aab` through `assertAndroidReleaseFiles`. Before clearing draft status,
`publish-release` verifies the live GitHub Release asset set (`assertReleaseAssets`),
builds and uploads the single reconciled `latest.json` from all `.sig` assets
(`buildUpdaterManifest`), and publishes by `release_id`. Patterns stay literal until
expansion inside the bundle directory, so unmatched patterns cannot silently
disappear. There is no separate dry-run workflow. The shared-action workflows
must exist at the selected tag; tags predating these actions need their original
workflow. No workflow optimization itself grants permission to tag or publish.

CodeQL keeps its weekly/manual scans and dependency/workflow-triggered main
scans. It analyzes JavaScript/TypeScript, Rust, Actions, the Homebrew Ruby
formula and our Android Kotlin plugins; the empty Python analysis job is removed.
The Java/Kotlin job compiles the two maintained plugin libraries with the Tauri
Android API selected by `Cargo.lock`. Its isolated Gradle project lives in
`.github/codeql/android`; it has no Rust, APK, signing or instrumentation tasks.
This scan covers plugin code, not the generated Android application scaffolding.
Kotlin needs compilation for CodeQL analysis ([GitHub build modes](https://docs.github.com/en/code-security/concepts/code-scanning/codeql/codeql-for-compiled-languages)).
To reproduce locally, resolve the API path with the workflow's `cargo metadata`
command, then run its Gradle compilation command from `.github/codeql/android`
with Java 17, Gradle 8.14.3 and Android SDK 36. Use a clean checkout without
signing configuration. Pass `--init-script .github/gradle/maven-central-mirror.gradle`
when Maven Central rate-limits the local network; the workflow always loads it. The reminder receiver regression tests run with
`gradle :folder:testDebugUnitTest` from the same project. They exercise the real
receiver method with mocked Android boundaries, checking every allowed action
and rejecting missing, unknown and lookalike actions before any context access.

## Documentation and landing notifications

Documentation pushes dispatch only the studio docs refresh. Releases and manual notification requests also refresh the product landing page, through one shared notification action. The release workflow calls it explicitly because releases published using `GITHUB_TOKEN` do not trigger another workflow ([GitHub event rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)).

## Ubuntu GStreamer build dependencies

CI, CodeQL and release builds explicitly request `libunwind-dev` alongside
`libgstreamer1.0-dev`. GitHub runners can ship an LLVM-specific libunwind
development package that conflicts with the system package; requesting the
system package directly lets APT resolve that replacement instead of reporting
an unsatisfied transitive dependency. Keep this selection in all three workflows.
See the [runner-image diagnosis](https://github.com/actions/runner-images/issues/9546).
