# Releasing and signing the apps

Who does what: building is automatic; **publishing is the owner's step** (TEAM-RULES §6). The
owner pushes a `v*` tag (or runs *Publish release* for an existing one); from there the GitHub
release is made by `publish-release.yml` (below), and right after it the release's `.msix` goes to
the Microsoft Store as a new submission, committed for certification (`ms-store-publish.yml`,
[Automatic submission](#automatic-submission-ms-store-publishyml)). Otherwise nothing here uploads
to a store, except TestFlight when the owner ticks it on a manual run.

## Where each platform ships (owner, 2026-09-25)

| Platform | Ships as | Signed | Updates |
|---|---|---|---|
| Windows | `.exe` (NSIS) on the GitHub release | no (SmartScreen: *More info → Run anyway*) | updates itself: downloads, asks to restart (from 1.1.3) |
| Windows | Microsoft Store (MSIX) | by the Store | the Store; the app never looks |
| macOS | notarised `.dmg` on the GitHub release (`desktop-signed.yml`) | Developer ID | updates itself from the signed `-mac.zip` (from 1.1.3) |
| Linux | AppImage on the GitHub release | no | updates itself (from 1.1.3) |
| Linux | `.deb` on the GitHub release | no | says a new version is out, links the download page |
| Android | signed `.apk` on the GitHub release | test key | the app's own GitHub check, then download and Android's installer |
| Android | Google Play (later) | Play upload key | Play; the app's check is off (`-Pcorehub.selfUpdate=false`) |
| iOS | TestFlight / App Store only, no file on the release | App Store | the App Store |

The Mac App Store is not planned.

## One version (owner, 2026-09-26)

Every Core Hub deliverable carries **one version**: the root `package.json` `version`, starting
at **1.1.0** — the hub (`/api/v1/health`, `/api/v1/meta`, the image's
`org.opencontainers.image.version`), the web client's printed version, the desktop app, the
Android `versionName` and the iOS `CFBundleShortVersionString`. It starts at 1.1.0 because the
old fork's apps used the same ids and reached 1.0.2 on TestFlight; the new ones must be newer.

Where it lives:

| Deliverable | Reads it from |
|---|---|
| Hub | `COREHUB_VERSION` when the image stamps it, else the root `package.json` (the server's own `package.json` in the desktop app's embedded hub) |
| Web client | `COREHUB_VERSION` at build time, else the root `package.json` (`packages/web/vite.config.ts`) |
| Image | `ARG COREHUB_VERSION` in `packages/server/Dockerfile` (default = the root version); `release.yml` passes the tag's version, or `<version>-preview.<run>` for a manual run |
| Desktop | `COREHUB_VERSION` (a tag, or the `version` input), else the root `package.json` (`apps/desktop/scripts/package.mjs`) |
| Android `versionName` | the root `package.json`, read by Gradle (`apps/android/app/build.gradle.kts`) |
| iOS `MARKETING_VERSION` | `apps/ios/project.yml` — a copy, because XcodeGen cannot read JSON |

The root version is a plain `X.Y.Z` (the App Store takes nothing else). **`pnpm version:check`**
(`scripts/version-check.mjs`, run in CI's "Lint, typecheck, contracts, client tests, build" job)
fails when a workspace `package.json`, the iOS `MARKETING_VERSION` or the Dockerfile default
differs from it, when Android's `versionName` is written out instead of read, and — on a `v*`
tag (the release and signed workflows run it there) — when the tag says another version.

To release: bump the root `package.json` only, run `pnpm version:check --write` (it copies the
version into every place above that keeps a copy), commit through a pull request, and once it is
on `main` tag that commit `vX.Y.Z` (the owner's step).

**Build numbers.** The signed workflows set Android's `versionCode` and iOS's
`CURRENT_PROJECT_VERSION` (`CFBundleVersion`) to the workflow's run number **+ 100**, computed in
a step (GitHub expressions cannot add), so every build is newer than the last and newer than the
old app's builds under the same ids (up to 63). A local or pull-request build is 1.

## App identity (owner, 2026-09-25)

| Platform | Identifier |
|---|---|
| Android `applicationId` | `com.twuijri.corehub` (the Kotlin packages stay `hub.core.android`, the `namespace`) |
| iOS app | `com.twuijri.corehub` |
| iOS share extension | `com.twuijri.corehub.share` |
| iOS App Group | `group.com.twuijri.corehub` |
| Desktop (`appId`, macOS bundle id) | `com.twuijri.corehub` |
| Apple team | `58QWJ228ZE` |
| Firebase project | `core-hub-66772` (Android app `com.twuijri.corehub`) |

The hub's APNs sender (`COREHUB_APNS_BUNDLE_ID`, or Device connections → Push senders) takes
`com.twuijri.corehub`.

## Pull requests stay unsigned

`android.yml`, `ios.yml` and `desktop.yml` build on every pull request without any secret, as
before: a debug APK, the iOS simulator build and tests, and unsigned installers. A fork builds
the same way. Android applies the Firebase plugin only when `apps/android/app/google-services.json`
exists (it is git-ignored), and signs a release only when `COREHUB_ANDROID_KEYSTORE` is set;
electron-builder signs macOS only when `CSC_LINK` is set.

## Signed builds

Three workflows, each run **only** by hand (Actions → Run workflow) or by a `v*` tag on `main`
— never on a pull request. `ios-signed.yml` runs on the tag itself; `android-signed.yml` and
`desktop-signed.yml` run on it through `publish-release.yml`, which calls them and attaches their
files to the release. On a manual run the signed files are kept as workflow artifacts only when
`keep_artifacts` is ticked: the repository is public, so anyone signed in to GitHub can download
an artifact. A release keeps them for 14 days. A release's Android `versionCode` is
*Publish release*'s run number **+ 1000**, so it is always newer than a build made by hand
(+ 100).

| Workflow | Makes | Secrets |
|---|---|---|
| `android-signed.yml` | signed `app-release.apk` + `app-release.aab`, Firebase configured | `ANDROID_TEST_KEYSTORE_B64`, `ANDROID_TEST_KEYSTORE_PASSWORD`, `ANDROID_TEST_KEY_ALIAS`, `ANDROID_TEST_KEY_PASSWORD`, `GOOGLE_SERVICES_JSON` |
| `ios-signed.yml` | App Store archive and `.ipa` (app + share extension); TestFlight when `upload_testflight` is ticked, then the TestFlight groups in `testflight_groups` (default `Owner`), and the public link: Beta App Review into `external_group` (default `Public`) | `IOS_CSC_LINK`, `IOS_CSC_KEY_PASSWORD`, `ASC_API_KEY_ID`, `ASC_API_KEY_P8`, `ASC_API_ISSUER_ID` |
| `desktop-signed.yml` | macOS dmg signed with Developer ID and notarised | `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` |

How each handles its secrets: they reach only the steps that need them, as environment
variables; files are written with `printf %s` into the runner's temp folder (the Firebase file
where its Gradle plugin reads it) and removed in an `always()` step; nothing prints a value; the
Android job keeps no Gradle cache.

### Android

The keystore (`ANDROID_TEST_*`) is a test key, not a Play upload key. `versionCode` is the
workflow's run number + 100 (`COREHUB_ANDROID_VERSION_CODE`, see One version above).
`GOOGLE_SERVICES_JSON` is the file Firebase gives for the Android app (as JSON, or base64); the
Google Services plugin refuses a file without a client for `com.twuijri.corehub`. Only a build
with that file has push: after sign-in the app takes an FCM token and registers it with the hub
(`devices.registerPush`), and a tapped push opens the page its notice is about. Any other build
(a pull request, a fork, a local debug build) links Firebase Messaging but never starts it, says
on This device that it has no push, and keeps the 15-minute background check.

**How the APK updates itself** (`apps/android/app/src/main/java/hub/core/android/phone/SelfUpdate.kt`,
DECISIONS §108). When the app comes to the front — at most once every six hours, the last check kept
on the phone — and whenever the person presses *Check for updates* on This device, it reads
`GET https://api.github.com/repos/twuijri/core-hub/releases/latest` with no token (only
`CoreHub-Android/<version>` in the User-Agent). A release counts when it is not a draft or a
pre-release, its tag is a plain `X.Y.Z` newer than the app's `versionName`, and it carries
`Core-Hub-X.Y.Z-android.apk` under this repository's release downloads — the name
`release-assets.mjs` gives it and the pattern the download page uses (a unit test reads both files).
The newer version shows as a card on New chat (*Update* / *Later*; Later hides that version until a
newer one), a row in Settings and a part of This device. *Update* downloads the APK into the app's
cache with a progress bar, keeps it only when its size equals the release's (and its SHA-256 equals
GitHub's `digest`, when GitHub lists one), then hands it to Android's installer through the
FileProvider. The first time, Android asks for *Install unknown apps* for Core Hub: the card opens
that setting and says so in one line. A rate limit (403/429), no network or an answer that is not a
release is quiet: nothing is shown, and This device says *try again later* only when asked by hand.
The update installs over the old app only because both are signed with the same key: keep
`ANDROID_TEST_*` (or move every user once, by hand, when the key changes). Copies of **1.1.2 or
older** have no updater: their users install the first version with it by hand, once.

**A build for Google Play** must turn it off (Play updates the app and forbids an app installing its
own updates): `./gradlew bundleRelease -Pcorehub.selfUpdate=false` (or
`COREHUB_ANDROID_SELF_UPDATE=false`). That build sets `BuildConfig.SELF_UPDATE = false` — the app
never asks GitHub, shows no card and says on This device that Google Play keeps it up to date — and
merges `app/src/noSelfUpdate/AndroidManifest.xml`, which removes `REQUEST_INSTALL_PACKAGES`. Any other
value than `true`/`false` stops the build. The GitHub APK keeps the default (`true`).

A developer who wants the same locally: put `google-services.json` in `apps/android/app/`, and
export `COREHUB_ANDROID_KEYSTORE` (a path), `COREHUB_ANDROID_KEYSTORE_PASSWORD`,
`COREHUB_ANDROID_KEY_ALIAS` and `COREHUB_ANDROID_KEY_PASSWORD` before
`./gradlew assembleRelease bundleRelease`.

### iOS

1. The Apple Distribution certificate (`IOS_CSC_LINK`, a base64 `.p12`) goes into a temporary
   keychain, deleted at the end.
2. `apps/ios/scripts/asc-profiles.mjs` signs in to the App Store Connect API with the key
   (`ASC_API_*`), finds that certificate in the team, and reuses or creates one App Store
   profile per bundle id (named `CoreHub CI <bundle id> <certificate id>`). It never deletes
   anything. Why not only `-allowProvisioningUpdates`: with automatic signing, `xcodebuild
   archive` signs for development first, which needs a development certificate on the runner
   and devices registered in the team; the App Store profiles need neither.
3. `xcodebuild archive` (manual signing, those profiles) and `xcodebuild -exportArchive`
   (`app-store-connect`) run with `-allowProvisioningUpdates` and the same key
   (`-authenticationKeyPath/ID/IssuerID`), so Xcode can fetch anything missing itself.
   `CFBundleVersion` is the workflow's run number + 100; `CFBundleShortVersionString` is
   `project.yml`'s `MARKETING_VERSION` (the root version) unless a manual run gives `version`.
4. The job checks both bundle ids, the entitlements (the App Group, and `aps-environment`
   `production`, which push needs) and the signature.
5. `upload_testflight` (a manual run only, off by default) uploads with `xcrun altool` and the
   same key.
6. After the upload, `apps/ios/scripts/testflight-distribute.mjs` adds the build to the TestFlight
   groups named in `testflight_groups` (comma-separated, default `Owner`; empty adds none). App
   Store Connect adds builds to an internal group by itself only when they come from Xcode's own
   upload ("Automatic for Xcode Builds"), not from altool, so without this step each build had to
   be added by hand. With the same key it finds the app by bundle id, waits until App Store
   Connect has processed the build (`processingState` `VALID`), and adds it to each group.
   - **Internal groups** (such as `Owner`) get the build straight away; no review.
   - **External groups** named here get it too, but their testers see it only after **Beta App
     Review** approves it. This step does not submit for review; step 7 does, for the public group.
   - **Slow processing**: after 30 minutes the step stops waiting and leaves a warning, not a
     failure; the upload succeeded, and the build can be added by hand (TestFlight → the group →
     Builds → +).
   - **Missing export compliance** (`MISSING_EXPORT_COMPLIANCE`) is a warning: the app declares
     `ITSAppUsesNonExemptEncryption = false`, so it should not happen; if it does, answer it on the
     build in TestFlight. The build is still added and becomes installable once answered.
   - A build Apple rejected, an unknown app or an unknown group name fails the step; the error
     lists the app's groups.

   The script's tests run in CI (`pnpm scripts:test`) against a fake App Store Connect.
7. **The public TestFlight link** (owner, 2026-09-27: send people a link instead of adding each
   tester by hand). After the groups, `apps/ios/scripts/testflight-public.mjs` runs when
   `external_group` is not empty (default `Public`; empty skips it):
   - It makes sure the external group exists with its **public link** on, at most
     `public_link_limit` testers (default 1000, Apple allows 1–10,000), and tester feedback on;
     it creates the group the first time. The link is printed in the log and in the **job summary**
     ("TestFlight public link (Public): https://testflight.apple.com/join/…"), and stays the same
     from one release to the next. It is also in App Store Connect → TestFlight → Public → Public
     Link. The repository and its Actions logs are public, so anyone can read the link; the limit
     caps how many can join.
   - It waits for processing like step 6 (at once when step 6 already waited), sets the build's
     **What to Test** (en-US and ar-SA) to `Core Hub X.Y.Z — what's new:
     https://github.com/twuijri/core-hub/releases/tag/vX.Y.Z`, submits the build for **Beta App
     Review** (unless it already waits for, is in, or passed review) and adds it to the group.
     Testers who joined through the link get it once Apple approves it (usually within a day; later
     builds of the same version are often approved at once).
   - It fills two non-personal Test Information fields when they are empty: the **Beta App
     Description** (from `apps/ios/fastlane/metadata/<locale>/description.txt`) and the **Privacy
     Policy URL** (from `privacy_url.txt`). Everything else is the owner's own and is never made up:
     when it is missing the step fails, names each field, and neither submits nor adds the build.
     The upload, the internal groups and the artifact are earlier steps and are already done.
   - A group name that is an internal group, a bad limit, or a build Apple rejected fails the step;
     slow processing is a warning.
   - Tag pushes do not upload to TestFlight, so they do none of this (unchanged).

On a developer's Mac, Xcode signs automatically with team `58QWJ228ZE`
(`DEVELOPMENT_TEAM` in `apps/ios/project.yml`).

### Desktop (macOS)

electron-builder's own variables: `CSC_LINK`/`CSC_KEY_PASSWORD` (from `MAC_CSC_*`, a Developer ID
Application `.p12`) sign the app with the hardened runtime, and `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` notarise it with `notarytool` and staple the
ticket. The job checks `codesign`, Gatekeeper (`spctl`) and the stapled ticket. Windows and Linux
installers stay unsigned (`desktop.yml`).

## What the owner does in the consoles

- **App Store Connect API key**: role *Admin*, or *App Manager* with access to Certificates,
  Identifiers & Profiles — the job creates the App Store profiles.
- **App IDs**: `com.twuijri.corehub` (Push Notifications, App Groups) and
  `com.twuijri.corehub.share` (App Groups), each with `group.com.twuijri.corehub` **assigned**
  in its App Groups configuration; a profile carries only the groups assigned there.
- **TestFlight**: an app record in App Store Connect for `com.twuijri.corehub`. The app icon
  App Store Connect requires is in the app (`apps/ios/CoreHub/Resources/Assets.xcassets`, made by
  `pnpm icons:build`).
- **TestFlight public link, once**: App Store Connect → Apps → Core Hub → **TestFlight** →
  **Test Information** (left column), then Save:
  - **Feedback Email** (English (U.S.), the app's primary language): where testers' feedback goes.
    The Beta App Description and Privacy Policy URL are filled by the workflow if empty.
  - **Beta App Review Information → Contact Information**: First name, Last name, Phone number,
    Email.
  - **Sign-in required** ticked, with the demo account's **User name** and **Password** (only
    there, never in the repository), and **Review Notes** with the demo hub's address (the notes
    in [docs/store/apple/review-notes.md](store/apple/review-notes.md) fit).

  Until these are filled, step 7 fails with the list of what is missing; after that each upload
  is submitted by itself.
- **Play**: the listing, graphics and screenshots are in `apps/android/fastlane/metadata/android`,
  and Actions → *Google Play upload* (`play-upload.yml`, by hand) builds the Play AAB
  (`-Pcorehub.selfUpdate=false`, the same release key) and sends it and/or the listing with
  fastlane supply, as a draft by default. It needs the secret `PLAY_SERVICE_ACCOUNT_JSON`. Every
  Play Console answer (Data safety, content rating, App access, Play App Signing, the closed test):
  [docs/store/google/README.md](store/google/README.md).

## App Store submission

Owner's decision (2026-09-25): the iPhone app goes to the App Store (no Mac App Store; Google Play
later). The listing, screenshots, privacy policy and review notes are prepared in the repository
([docs/store/apple/README.md](store/apple/README.md)). On the owner's request (2026-09-26),
Actions → *iOS App Store submission* (`ios-submit.yml`) readies a version through the App Store
Connect API (build, age rating, price and availability, content rights, release as soon as Apple approves it — owner, 2026-10-09) and lists
what only the owner can enter; with **submit** ticked it submits for review, and only when nothing
is missing. App Privacy and the demo account are always the owner's own entries in App Store
Connect.

Once, and again when the listing or the screenshots change:

1. **Listing and screenshots.** Actions → *iOS store screenshots* → Run workflow on `main`. Look
   at the artifact `corehub-store-screenshots`; when they are right, run it again with **upload**
   ticked. It sends the listing (`apps/ios/fastlane/metadata`) and the light screenshots to the
   version (the root version, or the `version` input), creating that version in App Store Connect
   if it is missing. For text alone: *iOS store listing* with **upload**.
2. **App Privacy** (App Store Connect → the app → App Privacy): "No, we do not collect data from
   this app", and the privacy policy URL
   `https://github.com/twuijri/core-hub/blob/main/docs/privacy.md` (the checklist:
   [docs/store/apple/README.md → App Privacy](store/apple/README.md#app-privacy-nutrition-label)).
3. **Age rating** (App Information → Age Rating): the answers in
   [docs/store/apple/README.md → Age rating](store/apple/README.md#age-rating-answers-to-app-store-connects-questionnaire).

For each version:

1. **A build.** Actions → *iOS signed build* → Run workflow with **upload_testflight** ticked.
   The run waits until App Store Connect has processed the build and adds it to the `Owner`
   TestFlight group (or the groups in **testflight_groups**), so it reaches the owner's devices
   without adding it by hand, then submits it for Beta App Review into the `Public` group, whose
   public link is in the run's summary.
2. **Pick the build.** App Store Connect → the app → the version in "Prepare for Submission" →
   **Build** → choose the build from TestFlight.
3. **App Review Information.** Tick **Sign-in required** and enter the demo account's username
   and password (only there, never in the repository). Paste the notes from
   [docs/store/apple/review-notes.md](store/apple/review-notes.md) into **Notes**, with the demo
   hub's address in place of `<DEMO_HUB_URL>`, and fill in the contact (name, phone, email).
   Check first that the demo hub answers and its model replies.
4. **Export compliance.** Nothing to answer: the app declares `ITSAppUsesNonExemptEncryption =
   false` (`apps/ios/project.yml`), so App Store Connect does not ask.
5. **Version details.** Check the version's text and screenshots, and the release choice
   (manual or automatic after approval).
6. **Add for Review**, then **Submit to App Review** on the page that follows — or run
   *iOS App Store submission* with **submit** ticked, which does steps 2 and 5 itself and submits
   only when step 3 and the rest are complete.

## The GitHub release (`publish-release.yml`)

On a `v*` tag on `main`, one workflow builds every file of the release and then, in its last job
(the only one with `contents: write`, through `GITHUB_TOKEN`), creates the tag's GitHub release —
or updates it if it exists — attaches the files and marks it **latest**:

| File on the release | Built by |
|---|---|
| `Core-Hub-Setup-X.Y.Z-x64.exe` | `desktop.yml` (Windows, NSIS, unsigned) |
| `Core-Hub-X.Y.Z-x64.msix` | `desktop.yml` (Windows, the Store package, unsigned) |
| `Core-Hub-X.Y.Z-arm64.dmg` | `desktop-signed.yml` (signed and notarised) |
| `Core-Hub-X.Y.Z-arm64-mac.zip` | `desktop-signed.yml` (the same signed app, what macOS updates from) |
| `Core-Hub-X.Y.Z-x64.dmg` | `desktop-signed.yml` (Intel Macs, signed and notarised; DECISIONS §152) |
| `Core-Hub-X.Y.Z-x64-mac.zip` | `desktop-signed.yml` (the Intel app Intel Macs update from; `latest-mac.yml` lists both zips) |
| `Core-Hub-X.Y.Z-x86_64.AppImage`, `corehub_X.Y.Z_amd64.deb` | `desktop.yml` (Linux) |
| `latest.yml`, `latest-mac.yml`, `latest-linux.yml` | electron-builder, beside the installers they name |
| `*.exe.blockmap`, `*-mac.zip.blockmap`, `*.dmg.blockmap` (when the build made them) | electron-builder |
| `Core-Hub-X.Y.Z-android.apk` | `android-signed.yml` (Gradle's `app-release.apk`, renamed) |
| `core-hub-dsh-plugin-X.Y.Z.tgz` | the `dsh-plugin` job (`pnpm --filter @core-hub/dsh-plugin pack:harness`; the DeepSeek Harness plugin for offline installs; tags from after 1.1.11) |

The names are fixed in one place, `apps/desktop/scripts/release-assets.mjs` (`releaseAssets` for
the downloads, `updateAssets` for what the updater reads), and a unit test
(`apps/desktop/tests/unit/release-assets.test.ts`) keeps them equal to electron-builder's
`artifactName`s and to what the `.deb`'s update check picks (`assetFor` in
`apps/desktop/src/shared/updates.ts`). The job refuses to publish when any file is missing, and
when an update feed names a file — in `path` or any `files[].url` — that the release does not carry
under that very name (`feedProblems`); `desktop.yml` and `desktop-signed.yml` run the same check
right after packaging (`release-assets.mjs check-feeds`), so a pull request that breaks a name fails
there first.

### How the apps update (DECISIONS §109, from 1.1.3)

- **Windows `.exe`, macOS, Linux AppImage**: about ten seconds after start and then every six hours,
  electron-updater reads the latest (non-pre-release) GitHub release's `latest*.yml` from
  github.com without a token, downloads the new version in the background,
  checks its SHA-512, and the page shows *Restart to update* / *Later*. It never restarts on its own;
  a downloaded version is also installed when the app quits. macOS installs only a build signed with
  the same Developer ID (Squirrel.Mac checks it); Windows builds are unsigned, so the `.exe` update is
  checked by its SHA-512 only.
- **Linux `.deb`**: the same schedule asks GitHub's releases API and says *Core Hub X is available*
  with a button to the download page (https://twuijri.github.io/core-hub/). Nothing is downloaded.
- **Microsoft Store**: the app never looks; the Store updates it.
- A switch in Settings → This device turns the automatic looks off; *Check for updates…* in the
  app menu (macOS), the Help menu (Windows, Linux) and the tray looks at once.
- **Copies of 1.1.2 or older have no updater**: they only link the installer, so their owners
  install 1.1.3 by hand once; from then on the app updates itself.
- A release made before this change (`--without=updates`, detected from the tag's code) carries no
  feeds; an app that finds none falls back to the releases API and links the download page.

The notes are short and in English: the downloads, the SmartScreen step for the `.exe`, and the
titles of the pull requests merged since the previous version tag (GitHub's own *generate release
notes* list, at most 20, with the full-changelog link).

One workflow with job dependencies, not `workflow_run`: the release job starts only when every
build of the same run succeeded, for the tag's commit, and reads their artifacts directly. The
image (`release.yml`) and iOS (`ios-signed.yml`) still run on the tag on their own. After the
release job, `ms-store` calls `ms-store-publish.yml` with the tag: the `.msix` goes to the
Microsoft Store ([Automatic submission](#automatic-submission-ms-store-publishyml)); it is a job
of its own, so a Store problem leaves the GitHub release as published.

**An existing tag** — Actions → *Publish release* → *Run workflow* on `main`, `tag` = e.g.
`v1.1.0`. It builds that tag's code with the workflows on `main`. A tag whose code predates the
Microsoft Store package (**v1.1.0** does) gets its release without the `.msix`, and its notes say
the Store package starts with a later version. For the Store, release a version made after this
change (for example 1.1.1: bump the root `package.json`, `pnpm version:check --write`, merge, tag).

## The DeepSeek Harness plugin on npm (owner, 2026-12-09)

The plugin (`packages/dsh-plugin`, ADR 0033) is on npm as **`@core-hub/dsh-plugin`** so a person
installs it in the harness by name and the harness's Plugins page offers **Update** when a newer
version is out (the harness updates only plugins installed from the registry, never a file). It
carries the release's version, like every package here. The npm account is `twuijri`, the
organisation `core-hub` (`corehub` was taken).

**Automatic after the first version (owner, 2026-12-19).** `dsh-plugin-npm.yml` (*DeepSeek
Harness plugin to npm*) builds the tarball (`pack:harness`: no development dependencies or scripts
in its `package.json`) and puts it on npm in one of two ways:

- **The first version only — staged.** While the `NPM_STAGE_TOKEN` secret exists (the package is
  not on npm yet), it runs `npm stage publish <tgz> --access public` with that token: a granular
  token for the `@core-hub` scope that may only stage (it cannot publish or approve); the current
  one was made 2026-12-19 and expires 2026-12-26. A staged version is not public: **the owner
  approves it** on npmjs.com → `@core-hub/dsh-plugin` → *Staged Packages* → *Approve* (2FA), or
  rejects it. One already staged cannot be staged again (approve or reject it first).
- **Every later release — published.** Without the secret it runs
  `npm publish <tgz> --access public --provenance` through **trusted publishing**: GitHub's OIDC
  token (`id-token: write`) exchanged by npm for a short-lived one, no secret, no approval. The
  version is public at once and the harness offers it as an update.

The workflow makes sure npm is 11.15.0 or later (`npm stage publish` needs 11.15.0, trusted
publishing with `npm publish` 11.5.1). A version that is already on npm is skipped.

It runs:

- on a `v*` tag on `main`, beside `publish-release.yml` (the tag must say the root version);
- by hand: Actions → *DeepSeek Harness plugin to npm* → *Run workflow* with **`main`** selected —
  it puts `main`'s current version up (how 1.1.11, the first, goes up). Any other branch is
  refused.

**The switch to automatic, once the first version is approved:**

1. npmjs.com → `@core-hub/dsh-plugin` → *Settings* → *Trusted Publisher* → GitHub Actions:
   organisation/user `twuijri`, repository `core-hub`, workflow `dsh-plugin-npm.yml` (the file
   name only), no environment.
2. Delete the `NPM_STAGE_TOKEN` secret and the token on npmjs.com.
3. The next run says "publishing through trusted publishing (OIDC)". Trusted publishing checks the
   workflow that started the run, which is why this is its own workflow and not a job of
   `publish-release.yml`. A new trusted publisher must publish once within two days of being set
   up, or it lapses; set it up close to a release or run the workflow by hand.

**The supported harness.** `engines.dsh` in `packages/dsh-plugin/package.json` names the harness
versions the plugin was tried with; the harness refuses any other. Widen it only with a change
record that shows the plugin working in that harness (packages/dsh-plugin/README.md).

## The Hermes watch (owner, 2026-09-28)

*Never fall behind Hermes, never release something that breaks.* The image pins one Hermes
Agent release, `HERMES_REF` in `packages/server/Dockerfile`, which must equal `HERMES_TESTED` in
`packages/server/src/modules/agents/catalog/hermes-versions.ts` (`node scripts/hermes-watch.mjs
current` fails otherwise); `HERMES_FLOOR` there is the oldest Hermes the hub still works with.
CI's `hermes-real` job runs every real-Hermes suite (`*.real.test.ts`) against both on every
pull request.

**Every day** (04:41 UTC, or Actions → *Hermes watch* → *Run workflow*), `hermes-watch.yml` asks
GitHub for NousResearch/hermes-agent's newest **stable** release (drafts and pre-releases never
count) and compares it with the pin. When it is newer, it builds the image with that tag and runs
every real-Hermes suite against it (`hermes-real-suites.yml`, the same setup as `hermes-real` with
the tag as input), then:

| Result | What the watch does |
|---|---|
| Every suite passes | Opens (or updates) one pull request **"Move the image to Hermes vX (Y)"** from `bot/hermes-<tag>`: the two pins moved, a change record, and the required checks started on it. **Never merged automatically** — the owner reviews and merges, then releases as usual. |
| Any suite fails, or the image does not build | Opens (or updates) one issue **"Hermes <tag> is not supported yet"** (label `hermes-watch`) listing each failing test and linking the run. The image stays on its pin. Fix the hub version-aware (the floor must keep passing) and move the pin by pull request (`node scripts/hermes-watch.mjs bump --ref <tag> --version <x.y.z>`). |
| The pin is the newest release | Closes the watch issue and any `bot/hermes-*` pull request still open. |

It does not spam: a release whose pull request is already open is not tried again (a dispatched
run with **force** tries it anyway), the bot branch is made once and never rewritten (commits the
owner adds stay), there is only ever one watch issue (renamed to the newest failing release), a
pull request the owner closed without merging is not reopened, and a newer passing release closes
the older release's bot pull request. It uses `GITHUB_TOKEN` only, with each job's own minimal
permissions. Opening pull requests needs *Settings → Actions → General → Allow GitHub Actions to
create and approve pull requests* (already on for the code-map bot); without it the run fails
with that hint and the move waits on its branch.

**On every image release** (`release.yml`), before building, the step *The Hermes this image
carries, and any newer one* prints one annotation (and the run summary): a notice when the image
carries the newest Hermes, otherwise a warning naming the newer release and what the watch found —
supported (its pull request) or not supported yet (its issue) — or that the watch has not tried
it. It is only information: it never blocks, delays or changes the release, and the image is built
from the pinned `HERMES_REF` whatever it says. Before tagging, read it (or run
`node scripts/hermes-watch.mjs status --repo twuijri/core-hub` locally) and merge a green Hermes
pull request first when you want the release to carry it.

## The CLIProxyAPI watch (2026-11-22)

The model gateway's translator is one pinned CLIProxyAPI release (`scripts/cliproxy/pin.json`,
`CLIPROXY_VERSION` in `packages/server/src/modules/models/gateway/locate.ts`; ADR 0029). Its model
catalogue does not wait for the pin: the running translator fetches CLIProxyAPI's published
catalogue at start and every three hours, and the hub's subscription rows follow it (DECISIONS
§140, amended 2026-11-22). Its code, its management API and the catalogue it keeps offline do.

**Every Tuesday** (05:17 UTC, or Actions → *CLIProxyAPI watch* → *Run workflow*),
`cliproxy-watch.yml` compares the pin with router-for-me/CLIProxyAPI's newest stable release and
keeps one issue (label `cliproxy-watch`) open while a newer one exists — renamed to the newest,
closed once the pin is the newest. It never moves the pin: a person reads the release notes (the
config file, the management calls in `gateway/cliproxy-management.ts`, `-codex-device-login`),
moves both pins by pull request, and the real-binary suites (`model-gateway-real`) decide.

## The download page (`site/`, GitHub Pages)

**https://twuijri.github.io/core-hub/** — one static page, English first (owner, 2026-09-26) with an Arabic toggle,
light and dark with the system. It offers the latest release's files for the visitor's system
(Windows `.exe`, the Apple Silicon and Intel `.dmg`s, Linux AppImage and `.deb`, the Android `.apk`), the
store buttons, and a short "Run your own hub" section with the Docker image.

- **Always current, no redeploy per release.** The browser reads
  `GET /repos/twuijri/core-hub/releases/latest` and picks each file by name
  (`site/src/releases.js`). `site/tests/releases.test.ts` checks those patterns against
  `apps/desktop/scripts/release-assets.mjs` and against the real v1.1.1 release, so renaming a file
  there fails the test. GitHub is asked on every visit and no answer is kept between visits
  (`cache: 'no-cache'` revalidates with GitHub's ETag), so the moment `publish-release.yml` marks
  the new release *Latest* the page offers it, and an older version never comes back from a saved
  copy (owner, 2026-09-26). The release is only created after every platform's build passes, so
  "Latest" always has all the files. When the API cannot be read (offline, rate-limited: 60 calls
  an hour per visitor), every button points at the releases page instead, never at a guessed URL.
- **Store buttons** are switched in `site/src/config.js`. Each shows *Coming soon* until its
  `enabled` is `true` and its `url` is an `https://` link:
  - **Microsoft Store:** `microsoftStore.enabled = true` once the listing is certified. The URL is
    already `https://apps.microsoft.com/detail/9MT62R5V3P5N`.
  - **Google Play:** `googlePlay.enabled = true` when the app is live there.
  - **App Store:** set `appStore.url` to the App Store link (`https://apps.apple.com/app/id…`) and
    `enabled = true`.

  Merging that change to `main` republishes the page.
- **Publishing** is `.github/workflows/pages.yml`. It runs on a push to `main` that touches
  `site/**` (or the tokens or the mark), or by hand from Actions → *Download page* → *Run
  workflow*. It builds `site/dist` (`pnpm --filter "@corehub/site..." build`) and deploys it with
  `actions/upload-pages-artifact` and `actions/deploy-pages`. Only the deploy job gets
  `pages: write` and `id-token: write`.
- **Local preview:** `pnpm --filter "@corehub/site..." build && pnpm --filter @corehub/site serve`,
  then open `http://127.0.0.1:4173/core-hub/`.

**Owner, one time:**

1. Repository **Settings → Pages → Build and deployment → Source: "GitHub Actions"**.
2. Actions → *Download page* → *Run workflow* on `main` (or merge any change under `site/`).
3. The page is at https://twuijri.github.io/core-hub/. The *github-pages* environment it creates
   accepts deployments from `main` only by default; leave it that way.

**Optional custom domain** (for example `download.<your domain>`):

1. At the DNS provider, add a `CNAME` record from that name to `twuijri.github.io`.
2. Settings → Pages → **Custom domain**: enter the name and save; wait for the DNS check, then tick
   **Enforce HTTPS**.
3. Optionally verify the domain under your account's Settings → Pages, so no other repository can
   claim it.

With the Actions source no `CNAME` file is needed in `site/`. The page's links are relative, so it
works at `/core-hub/` and at a domain root alike.

## Windows

### The `.exe` (unsigned)

The NSIS installer is not code-signed, so Windows SmartScreen may say *Windows protected your PC*:
**More info → Run anyway**. The release notes say so. It updates itself from the GitHub releases
(`latest.yml`, DECISIONS §109); the update installs silently into the folder chosen the first time. For later: [SignPath Foundation](https://signpath.org) signs open
source projects for free; that would remove the warning.

### Microsoft Store (MSIX)

The product in Partner Center (public values, in `apps/desktop/electron-builder.config.cjs`):

| | |
|---|---|
| Identity Name | `AbdulazizAltuwijri.CoreHub` |
| Publisher | `CN=814A0A23-0E7E-4406-8883-4E483DF08BDA` |
| Publisher display name | `Abdulaziz Altuwijri` |
| Store ID | `9MT62R5V3P5N` |
| Package family name | `AbdulazizAltuwijri.CoreHub_ndbdgnrvvdj6j` |

- electron-builder's `appx` target makes it: display name *Core Hub*, languages `en-US` and `ar`,
  the brand tiles in `apps/desktop/assets/appx` (made by `pnpm icons:build`, each at 100/200/400 %
  and the taskbar sizes), the `corehub://` protocol, x64, Windows 10 1809 or later.
- Version `X.Y.Z.0` (`msixVersion` in `release-assets.mjs`): the Store keeps the fourth part and
  requires it to be 0. A preview suffix is dropped.
- It is a second packaging run, `COREHUB_CHANNEL=store pnpm --filter @corehub/desktop package
  --win` (`scripts/package.mjs`), which stamps `corehubChannel: store` into the app. That build
  never checks GitHub (and Electron's `process.windowsStore` turns the check off inside any MSIX
  too); This device → Updates says *Updates come from the Microsoft Store* and links the Store
  page.
- Unsigned: the Store signs what it publishes. Windows installs only a signed package, so the
  `.msix` on the release is the file to upload to Partner Center (and to sign yourself for a
  sideload test), not for people to install.

**Checked on every pull request** (`desktop.yml`, Windows job): the manifest (identity,
publisher, `X.Y.Z.0`, both languages, protocol, tiles, `runFullTrust`) and the store stamp inside
the app; then a copy signed with a throwaway certificate for the same publisher is installed,
its package family name must equal Partner Center's, and it is started as Windows starts a Store
app, in local mode: the embedded hub must answer `/api/v1/health` and write its database.

**How the app behaves inside the MSIX** (desktop bridge, full trust, file-system virtualisation).
The first point is what the pull-request run shows; the Hermes points follow from how Microsoft
documents MSIX virtualisation and are not run in CI (they need Hermes's installer and network):

- *The embedded hub* runs from the read-only install folder (`WindowsApps`) but writes only to its
  data folder, `%APPDATA%\Core Hub\local-hub`. Inside the package Windows redirects that to the
  package's own folder, `%LOCALAPPDATA%\Packages\AbdulazizAltuwijri.CoreHub_ndbdgnrvvdj6j\LocalCache\Roaming\Core Hub`
  — writable, and seen the same way by the app and the hub it starts. **Uninstalling the Store app
  deletes that folder**, and with it the local hub's data (the `.exe` build keeps it).
- *Hermes already installed* (by its own installer, outside the app) is found: the app reads the
  real `%LOCALAPPDATA%\hermes` and PATH through the merged view.
- *Install Hermes from the app* runs Hermes's installer as a child of the app, so it runs inside
  the package too: what it writes under `%LOCALAPPDATA%` and its PATH change (`HKCU`) are the
  package's private copies. The app and its hub see that Hermes; a terminal outside does not, and
  uninstalling the Store app removes it. The local hub runs Hermes with a home inside its own data
  folder, so that is consistent — but a person who also wants Hermes in a terminal should install
  it with Hermes's installer themselves (the `.exe` build has no such limit).
- *The `corehub://` protocol* comes from the manifest; the app does not register it itself. It
  does not set its own AppUserModelID either (the package gives it one; a different one would
  lose its notifications).
- The local helper listens on 127.0.0.1 as in the `.exe` build (a full-trust app may).

### The first Microsoft Store submission (by hand)

1. Download `Core-Hub-X.Y.Z-x64.msix` from the version's GitHub release (Assets).
2. [Partner Center](https://partner.microsoft.com/dashboard) → Apps and games → **Core Hub** →
   **Start submission**.
3. **Pricing and availability**: markets, *Free*, visibility (public, or private for a first
   test).
4. **Properties**: category *Productivity* (secondary *Developer tools*); privacy policy URL (the
   app signs people in to a hub — required); support contact and website
   (`https://github.com/twuijri/core-hub`).
5. **Age ratings**: the IARC questionnaire. The app shows what AI agents and the hub's other
   members write, so answer *yes* to users interacting and sharing content; no violence, no
   purchases.
6. **Packages**: upload the `.msix`. Partner Center reads the identity, the version `X.Y.Z.0`, x64
   and the languages from it. It asks why the package needs the restricted capability
   `runFullTrust`: *Core Hub is a desktop (Electron) app packaged with the Desktop Bridge; it runs
   as a full-trust Win32 process and starts its embedded hub as a child process.*
7. **Store listings**: add English and Arabic; the texts are drafted in
   `docs/store/microsoft/listing-en.md` and `listing-ar.md` (description, short description,
   features, search terms, what's new). Screenshots: at least one per language, 1366×768 or
   larger.
8. **Submission options**: publish as soon as it passes, or manually.
9. **Submit to the Store**. Certification takes up to a few business days.

A later version is automatic (below). By hand, only when the workflow cannot run: the same steps
from *Update* on the existing submission, with the new `.msix` (its version must be higher).

### Automatic submission (`ms-store-publish.yml`)

Owner's standing decision (2026-10-05): every release goes to every store at once. After
`publish-release.yml` has published the GitHub release, its `ms-store` job calls
`ms-store-publish.yml` with the tag, on a Windows runner:

1. Downloads `Core-Hub-X.Y.Z-x64.msix` from that release (`gh release download`). A release
   without one (v1.1.0) gets a notice and nothing is sent.
2. Installs the **Microsoft Store Developer CLI** (`msstore`, [microsoft/msstore-cli](https://github.com/microsoft/msstore-cli),
   the version in `MSSTORE_CLI_VERSION`) with Microsoft's action
   `microsoft/microsoft-store-apppublisher` (pinned by commit), and signs it in with
   `msstore reconfigure --tenantId … --sellerId … --clientId … --clientSecret …` (it checks
   them against Partner Center; telemetry is then turned off).
3. Stops if a submission is **already in progress** at Microsoft (committed, in pre-processing,
   certification, release or publishing): Partner Center takes one at a time. The error names the
   submission and its status; the GitHub release is not affected. An unfinished draft or a failed
   submission is replaced instead (a warning says so).
4. `msstore publish Core-Hub-X.Y.Z-x64.msix --appId 9MT62R5V3P5N --priceId Free --noCommit`: a
   new submission cloned from the last published one (listings, screenshots, properties, age
   rating and availability stay as they are in Partner Center), the old `.msix` marked for removal
   and this one uploaded, kept as a draft. `--priceId Free` states the price Core Hub has anyway:
   without it the CLI refuses a product whose price Partner Center manages per market. The
   variable `MS_STORE_PRICE_ID` overrides it.
5. **What's new**: the Google Play release notes of the tag
   (`apps/android/fastlane/metadata/android/{en-US,ar}/changelogs/default.txt`) when their first
   line names the version (`Core Hub 1.1.9` / `كور هب 1.1.9`), else one line, *Core Hub X.Y.Z:
   improvements and fixes. What changed: <the GitHub release>*. Arabic for an Arabic listing,
   English for every other. Written into the draft with `msstore submission get` / `submission
   update` (Microsoft's documented way); if that fails, a warning, and the draft keeps the previous
   text.
6. `msstore submission publish` **commits** it, and the job waits (up to 20 minutes) until
   Microsoft has taken it in: *PreProcessing* or *Certification* ends green, *CommitFailed* red with
   Microsoft's errors. Certification itself takes up to a few business days; *Submission options*
   in Partner Center decides whether it is published as soon as it passes.

Microsoft's rule: the CLI only updates an app whose **first submission was published** through
Partner Center (done by hand, above), and only a free one.

**Credentials, once** (the owner, in Partner Center and GitHub):

1. Partner Center → **Account settings** → **User management** → **Microsoft Entra applications**
   → *Create Microsoft Entra application* (or add an existing one), role **Manager**. Its page
   shows the **Tenant ID** and **Client ID**; **Add new key** there gives the **client secret**
   (shown once; it expires — note the date).
2. Partner Center → **Account settings** → **Legal info** → **Developer** tab: the **Seller ID**.
3. GitHub → the repository → Settings → **Secrets and variables** → **Actions**:
   - **Variables** tab: `MS_STORE_TENANT_ID`, `MS_STORE_SELLER_ID`, `MS_STORE_CLIENT_ID`
     (identifiers, not secret; `MS_STORE_PRICE_ID` only to override `Free`);
   - **Secrets** tab: `MS_STORE_CLIENT_SECRET`.

Until all four are set the job ends green with a notice *Microsoft Store skipped* and the list of
what is missing. When the client secret expires, the sign-in step fails: add a new key in Partner
Center and replace the secret.

**Again, or for an older tag**: Actions → **Microsoft Store publish** → Run workflow, `tag` = e.g.
`v1.1.9` (empty = the latest release). Do that after an *already in progress* stop, once that
submission is published, or after a failure the log explains. The run summary links Partner
Center.
