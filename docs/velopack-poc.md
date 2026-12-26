# Velopack migration experiment — not production

Base: the reviewed TUNE #11 source. This local branch replaces the vulnerable
electron-builder and electron-updater dependency trees with stable Velopack 1.2.161,
Electron Packager 20.3.1, ASAR 4.3.4 and the already-resolved extract-zip 1.0.5.
Electron 44.13.3 is unchanged. No dependency overrides were added; the existing
@electron/get pin is unchanged. The complete npm audit is still required at the
same moderate threshold. The regular distribution command and Release workflow
are **intentionally blocked**, including if someone accidentally tags this branch.
The existing production GitHub feed, NSIS release, and user installation are untouched.

## What the experiment implements

- The official native Velopack JS SDK runs before Electron initialization;
  auto-apply on startup is disabled. No install/update/uninstall hook performs
  service registration, elevation, UI, driver or other machine work.
- Main-owned update state uses the existing guarded renderer IPC, no window-supplied
  payload/path/hash. Signed Ed25519 metadata binds a stable newer version,
  appId, experiment channel, exact full package filename, SHA256, size and
  issuance/expiry; no downgrade or delta is accepted. The native pending package
  API returns empty SHA fields, so actual local bytes are independently verified
  after download, after restart/check and immediately before explicit apply.
  Bad/expired/missing signatures, mismatch or tampered bytes refuse application.
  A signed current-version manifest plus no native offer means up to date;
  a missing higher signed release does not. The local fixture key cannot
  authorize a production channel; there is no compiled-in live feed/key.
- Explicit check, download, progress, ready, defer and restart are distinct;
  the original renderer visuals and both languages are intact. Application update
  cannot begin during a machine-changing IPC request, nor can a change begin
  while apply is preparing/quitting. No silent install on exit. Native apply scheduling is deferred until Electron's final will-quit event; canceled beforeunload/quit leaves the old app and ready update, with no native force-exit timer.
- App ID/AUMID remains `com.tune.optimizer`, product name Tune, profile
  `%APPDATA%\Tune` and service contract/manifest unchanged, no data copy.
  The .NET/PowerShell service is built by the existing script, never re-signed
  after its manifest. Packager stages only the app/renderer/runtime dependencies;
  unpacks native SDK; VPK packs the separate `tune-poc` channel. The script
  verifies service bytes and ASAR/native module in the final extracted .nupkg,
  verifies feed hash/size, and forbids signing credentials/ambient VPK options.
  The POC is unsigned, local, and refuses self-hosted/real machines.

## Disposable Windows acceptance to authorize separately

Use a fresh GitHub-hosted disposable Windows VM only; never the owner's PC.
The dedicated `.github/workflows/velopack-poc.yml` is configured to run only on
a push to the exact `experiment/velopack-qa-integrated-20261226` branch, once
separately authorized. It uses read-only repository permissions, no production
secrets, no release/publish step or production artifact upload. The acceptance
job reports its own real automated results and fails on any missing check.
A distinct production-readiness job runs afterward and intentionally fails
until post-backup transactional rollback and a signed production update chain
are independently proven. The legacy NSIS CI jobs remain intact but intentionally
fail the blocked dist command if a PR is opened. Do not ignore genuine failures
or claim production readiness. No workflow was dispatched from this local work.

On the runner, restore the pinned local .NET tool (`dotnet tool restore`),
run `npm ci`, `npm test`, `npm run build`, and the unchanged
`npm audit --audit-level=moderate`. Use `TUNE_VELOPACK_POC=1` only there:

```powershell
$env:TUNE_VELOPACK_POC='1'
$fixture=Join-Path $env:RUNNER_TEMP 'tune-velopack-fixture'
node scripts/velopack-poc/fixture.cjs init $fixture
npm run dist:velopack-poc -- --version 1.4.2 --fixture-config "$fixture/config.json"
npm run dist:velopack-poc -- --version 1.4.3 --fixture-config "$fixture/config.json"
node scripts/velopack-poc/fixture.cjs sign $fixture 'velopack-poc-output/1.4.3/feed' 1.4.3
```

The fixture key is ephemeral, outside source/app, and not uploaded; the
fixture feed is a runner-local FileSource. Test the unsigned 1.4.2 Setup only
in that isolated VM (this is a synthetic Velopack baseline, not the real
published NSIS 1.4.2). Start the installed app through its actual shortcut,
seed synthetic settings and history using ordinary UI/IPC, enroll/remove a
test licence and verify DPAPI, explicitly opt into the service from Settings
where appropriate. Confirm correct profile path, RTL, accessibility and all
pages before continuing. Check the local signed update, decline/defer before
download, close/restart stays on old app; download, close/restart stays old
until explicit restart; recheck ready against the signed manifest and actual
package bytes. Test mutated package and expired/incorrect signer/version
negative controls: no apply or OS mutation. Re-create an authentic fixture
and explicitly restart; verify higher installed binary, actual relaunch, same
settings/history/DPAPI, same running service bytes/version until explicitly
updated, then compare final service manifest/running contract. The automated harness holds a real file handle in current from outside the
package, calls the native Update.exe in silent mode to force locked-current
refusal, requires the exact native error and nonzero exit, the old app's
automatic relaunch, retained lock and unchanged service. It then releases
the fixture lock and uses the actual normal renderer updater for cancellation
and successful apply. This is pre-replacement refusal, not transactional
post-backup rollback. The latter remains a separate production gate. Test same service contract
(no needless update). Review accessibility, English/Hebrew, uninstall only
after explicit removal of the service, and no retained fixture files/keys
outside the runner. No real driver installation or hardware actions.

## Boundaries and remaining release blockers

- A Linux-hosted Electron Packager cross-build actually produced Windows x64 Tune.exe,
  with the real TUNE ASAR/bootstrap entry and unpacked Windows native SDK; the
  extra service resource in that cross-build was an inert synthetic fixture and
  its bytes were preserved. This is not a real service or a VPK installer.
- A real Velopack two-version Windows installer, elevation, update/relaunch,
  rollback on lock/cancel, service manifest in a final Windows .nupkg,
  native DLL unpack, DPAPI and RTL must pass on that actual disposable Windows
  runner. The pinned stable 1.2.161 source
  (https://github.com/velopack/velopack/blob/1.2.161/src/bins/src/commands/apply_windows_impl.rs)
  explicitly retries the initial current-directory backup rename and refuses
  a locked old directory; if the subsequent staged-to-current rename fails it
  reports a possibly broken state, and the rollback code is commented out.
  Do not claim native transactional rollback. A possible supported recovery
  is an independently verified signed prior installer repair/reinstall with the
  profile outside the install root and explicit service handling; it is not
  proven by this experiment and must be rehearsed separately before production.
  Linux synthetic native SDK check/download and unit tests do not
  prove those Windows behaviors.
- Velopack's one-click Setup replaces the NSIS wizard: no equivalent localized
  install-location wizard is demonstrated. Installer language/accessibility
  still requires acceptance. First run uses the app's existing explicit
  Settings installation action; the service is not installed silently.
  Uninstalling without removing the service first can leave it registered;
  a production user-facing uninstall flow must address this before release.
- Sole existing NSIS user permits an approved one-time transition, not silent
  migration: close old app, preserve/backup Tune profile, orderly remove old
  service/app via explicit UI, install new signed Velopack release, confirm
  existing data and new service. The old NSIS uninstaller calls
  `--uninstall-service` against the same machine-wide TuneService; uninstalling
  it after installing/enabling Velopack could remove the new service. A separate
  disposable published NSIS 1.4.2→Velopack cutover rehearsal is mandatory:
  verify profile backup, old uninstall first, new install/explicit service opt-in,
  no stale old shortcuts or uninstall entry, correct data/service and rollback.
  No real migration has been performed.
- Production requires a signed installer/update chain, pinned public release
  verification key and trusted HTTPS source, separately designed release/auth
  policy and key rotation/revocation, independent signed package verification
  and true Windows signer/rollback acceptance. This POC's local test key/feed
  cannot ship. Avoid downgrades; roll forward with a new signed version or use
  an explicitly authorized recovery installer. Local same-user tampering
  between final file check and native apply is not claimed to be protected
  against an attacker already controlling the account; production signature
  and update-executable trust are required.
- Official references: https://docs.velopack.io/getting-started/javascript ,
  https://docs.velopack.io/integrating/overview ,
  https://docs.velopack.io/reference/cli/content/vpk-windows ,
  https://docs.velopack.io/packaging/signing ,
  https://docs.velopack.io/packaging/installer .

After every native acceptance check passes, the runner installs and uninstalls the exact target 1.4.3 Setup standalone, checks the profile and service absence, and retains only that unsigned VM-only Setup, its SHA-256 and usage warning as a three-day CI artifact. No feed or fixture key is uploaded. It cannot update outside the disposable runner and is not a production distribution.


## Production preparation (not release approval)

A staged production config contains only `{"mode":"production","publicKey":"<approved Ed25519 SPKI public PEM>"}`. The shipped source remains disabled; an approved build explicitly embeds this config. The sole controller uses the canonical public OrMeirDev/Tune GitHubSource on `tune-stable`; the existing local test channel is distinct. The independently signed `tune-release.json` binds the full nupkg identity, version, channel, size, SHA-256 and validity window. A stale/cross-channel/tampered manifest remains a refusal. GitHub latest asset retrieval accepts only HTTPS GitHub release redirects and a bounded response. Seven-day expiry requires an explicitly operated signing/refresh process; no update is offered when a manifest expires.

The shared packager can prepare, but cannot publish, a signed artifact with `node scripts/velopack-poc/package.cjs --version <reviewed-version-above-1.4.2> --production-config <runner-temp-config.json>`. It requires exact hosted Windows opt-in `TUNE_VELOPACK_RELEASE_PREPARE=1`, a separately approved current code-signing certificate (PFX path, protected password, same thumbprint already present in runner user's certificate store), a timestamp service, and a matching separately managed Ed25519 private metadata key file under runner temp. The private key/password are not staged, logged or uploaded. The script signs via pinned vpk, excludes the previously signed service from re-signing, checks final service bytes and Authenticode signer/validity/timestamp of actual final Setup, app and service, then signs metadata. Existing release workflow remains blocked pending the real acceptance gates. No production key, certificate, feed or publication has been configured.

### Recovery and one-time NSIS cutover

Velopack 1.2.161 `apply_windows_impl.rs` backs up current then attempts the replacement; the upstream error explicitly requires repair/reinstall if replacement fails. Do not claim transactional automatic rollback. Its official `install.rs` prompts for overwrite/repair, backs up the existing root and attempts restore on install failure. The safe supported recovery is an explicitly chosen, independently Authenticode-verified Setup of the same reviewed version (or a separately authorized compatible prior version), using Velopack's normal repair/reinstall. No custom privileged updater, backup-folder copying or silently downgrading app/data. If Setup cannot recover, stop and retain evidence/profile; escalate to support. The hosted acceptance simulates the post-backup missing-current state, runs the same target Setup, checks app version, DPAPI/settings/history and unchanged current service, then explicitly removes service. This is a rehearsal of recovery, not a proof of upstream transactional rollback or of signed production distribution. It must actually pass before claiming repair support.

Sole existing NSIS user: first back up the closed app's complete `%APPDATA%\Tune` directory (including Chromium Local State needed for same-profile DPAPI) privately on same Windows user, verify the backup before continuing, explicitly remove old NSIS app/service FIRST, confirm old shortcuts/uninstall registration gone, then install verified signed Velopack Setup. Confirm saved settings/history and licence state before explicitly enabling the bundled service in Settings. Do not uninstall the old NSIS after the new service is enabled; old uninstall removes the same TuneService. Keep the backup until verified. Rehearse the exact procedure separately in disposable Windows, including cancellation/no mutation and same-user profile recovery; no real customer PC action is authorized here.


### Canonical preparation and ordinary CI

`npm run dist -- --version <reviewed higher stable version> --production-config <approved runner-local JSON>` is the canonical signed preparation entry. It refuses missing explicit inputs and does not accept a fixture argument or publish switch. `npm run release` is deliberately held. The release workflow is manual-only, exact reviewed MAIN SHA/version/notes, protected signing environment, required ordinary CI and fresh audit; it produces local prepared output on the disposable runner only, never uploads/tags/publishes. No signing secrets or environment approval are configured by this source change.

Ordinary CI preserves the prior required package job and native signed throwaway certificate checks, DPAPI cross-user, deadlines, journal, containment, admin helper, actual service tamper/ACL/rollback/uninstall. It prepares an explicitly throwaway-signed Velopack package on the test channel, never a production key. The prior upgrade job explicitly rehearses the pinned published NSIS 1.3.1 and 1.4.2 uninstall-to-new-Setup transition and then actual Velopack full update/repair/negative controls. Both ordinary jobs need genuine hosted native success; no skip or waiver. Current legacy automated in-place NSIS updating is intentionally not offered after the installer migration.

To keep the seven-day manifest expiry operational without rebuilding a package, a separately approved hosted signing runner can run `node scripts/velopack-release/refresh-metadata.cjs <approved-config> <prior-signed-manifest> <exact-package-directory> <new-output-dir>/tune-release.json`. It requires explicit `TUNE_VELOPACK_METADATA_REFRESH=1`, the pinned private metadata key in runner temp, validates the prior signature at its original issuance, rehashes exact original full package bytes, and exclusively writes a new manifest that keeps the same identity and hash. It does not download, upload, mutate the old manifest or publish. Production must separately authorize metadata replacement against the exact latest release; no refresh automation is configured. Publication remains closed pending native results, production key/certificate qualification and approval.


### Metadata renewal operational release gate

The signed full package remains immutable. The current client reads `https://github.com/OrMeirDev/Tune/releases/latest/download/tune-release.json`; its seven-day authorization expires independently of the binary. A currently installed client cannot report verified up-to-date, an older client cannot offer the update, and a previously downloaded package cannot apply after expiry. The day-eight injected-clock regression verifies all three refuse safely and recover using a newly signed envelope of the exact same package bytes, without re-downloading a verified pending package.

Before public distribution, assign a named release-metadata owner and backup, schedule renewal before expiry (for example every 72 hours with alerting before day seven), choose and verify a stable, refreshable HTTPS metadata endpoint, and rehearse publishing renewed metadata with rollback/error alerts. GitHub immutable-release assets cannot be replaced; do not disable immutability or delete/recreate binary releases for renewal. If immutable releases are used, an independently approved refreshable metadata endpoint and corresponding compiled pinned transport allowlist are required before shipping the production config. Keep the binary's signed manifest identity, channel, version, size and hash checks. Roll forward with a signed exact envelope, never relax expiry. No owner, automated renewal, endpoint or credentials have been configured by this experiment.

Azure Artifact Signing, if later selected, is a distinct signing integration: the existing PFX-based `CSC_LINK` / certificate-in-store signing flow cannot be assumed compatible. No provider account, purchase or integration has been configured.
