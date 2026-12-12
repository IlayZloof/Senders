# iOS and Android apps (Capacitor)

Senders ships as a website (Cloudflare Worker + static assets) and as iOS/Android apps built with
Capacitor 9 from the same Vite build. Freestyle (`fs-admin`) uses the same structure and CI, and this
setup follows it.

| | dev | prod |
|---|---|---|
| Git branch | `dev` | `main` |
| Bundle id / application id | `co.aviz.senders.dev` | `co.aviz.senders` |
| App name | Senders Dev | Senders |
| Web config | `config/dev.env` | `config/prod.env` |
| App origin (`VITE_APP_ORIGIN`) | https://dev.senders.aviz.co.il | https://senders.aviz.co.il |
| Worker today | senders-dev.ilay-zloof.workers.dev | senders-ops.ilay-zloof.workers.dev |
| Search engines | noindex | indexable (except private pages) |
| Supabase | dev project (**does not exist yet**, placeholders) | current project (values only in GitHub secrets) |

## Architecture

- **Web bundle in the app.** `vite build --mode dev|prod`, then `scripts/prepare-native-web.mjs` copies
  `dist/` to `native-web/` (Capacitor `webDir`). It leaves out the service worker, the manifest,
  `_headers`, `_redirects` and source maps, and downscales the spot and hero photos to a maximum edge of 1600 px (about 88 → 21 MB).
  It fails above 60 MB.
- **Pages** are loaded from `capacitor://localhost` (iOS) or `https://localhost` (Android), so links
  must use explicit `.html` paths. `js/native/platform.js`: `isNative()`, `apiUrl(path)` (the app
  calls the Worker at `VITE_APP_ORIGIN`; the web uses relative paths) and `publicUrl(path)` (share links
  and the password-reset redirect).
- **Worker CORS** (`worker.js`): the authenticated `/api/*` endpoints allow only `DEFAULT_ALLOWED_ORIGINS`
  (the Capacitor origins, localhost, both domains and both workers.dev hosts) plus the Worker var
  `ALLOWED_ORIGINS` (comma separated). `/api/resolve-maps-url` stays `*`.
- **Service worker** is not registered in the app (`registerServiceWorker` returns early when native).

### Files

| Path | What |
|---|---|
| `capacitor.config.ts` | `SENDERS_ENV=dev|prod` picks the app id and name; plugin config |
| `config/dev.env`, `config/prod.env` | Public build config per environment (`VITE_*`). Placeholders `__MISSING_*__` |
| `vite.config.js` | Loads `config/<env>.env` by mode; robots/noindex plugin; page inputs |
| `scripts/check-env-bundle.mjs` | Fails on secrets in the bundle, on values of the other environment, and (release) on placeholders |
| `scripts/prepare-native-web.mjs` | `dist` → `native-web` |
| `scripts/ios-env-xcconfig.mjs` | Writes `ios/App/Config/Env.xcconfig` (bundle id, name, Google URL scheme) |
| `scripts/android-version.mjs` | versionCode from the CI run number |
| `scripts/native-assets.mjs` | Icons and splash screens from `public/icons/icon-512.png` |
| `js/native/*.js` | Platform helpers, native sign-in, push |
| `server/*.js` | Worker API: account deletion, push, Supabase/FCM helpers |
| `ios/App/fastlane`, `ios/App/Gemfile` | TestFlight lane |
| `.github/workflows/android-release.yml`, `ios-release.yml` | Store pipelines |

## Environments and config

`vite` / `--mode dev` → `config/dev.env`; `vite build` / `--mode prod` → `config/prod.env`. Priority
(highest first): real environment variables, root `.env*` files (the web deploy workflows write
`.env.local` from secrets), `config/<env>.env`. In the client, values shaped like `__NAME__` count as
unset (`configured()` in `js/store.js`).

Supabase per environment:

- **prod** = project `rtaqgkaobhecupjzxdex` (`https://rtaqgkaobhecupjzxdex.supabase.co`, in `config/prod.env`).
  The existing unsuffixed GitHub secrets `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` are the prod values. The
  web deploys and the prod (`main`) native builds use them. There are no `_PROD` Supabase secrets.
- **dev** = a separate project that does not exist yet (placeholders in `config/dev.env`). Dev native builds
  use only `VITE_SUPABASE_URL_DEV` / `VITE_SUPABASE_ANON_KEY_DEV`. If either is missing, the Android/iOS
  release workflows **skip the dev build with a warning**. A dev app never silently talks to the prod
  project. The dev **web** deploy (`deploy-dev.yml`) is unchanged: it still builds with the unsuffixed
  (prod) secrets until the dev project exists.

| Key | Meaning |
|---|---|
| `VITE_ENV` | `dev` / `prod` |
| `VITE_APP_ORIGIN` | Public origin: API base in the app, share links, reset redirect |
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` | Public Supabase config (anon key only) |
| `VITE_ADMIN_EMAIL` | Existing admin email check |
| `VITE_GOOGLE_WEB_CLIENT_ID` | Google OAuth **Web** client (native Google sign-in on both platforms; Supabase audience) |
| `VITE_GOOGLE_IOS_CLIENT_ID` | Google OAuth **iOS** client (iOS sign-in + URL scheme) |
| `VITE_APPLE_WEB_ENABLED` | Optional; `true` shows Sign in with Apple on the website (needs the Apple Services ID in Supabase) |
| `VITE_PUSH_ENABLED` | `true` only in builds that include the Firebase config (CI sets it) |
| `VITE_SUPPORT_EMAIL` | Support address on the legal pages (`__SUPPORT_EMAIL__` until chosen) |
| `VITE_NOINDEX` | `true` (dev) keeps noindex; `false` (prod) makes public pages indexable |

Never put service-role keys, the Firebase service account, push secrets or signing material in
`config/*.env`. The bundle check fails if they show up.

### Local builds

```sh
npm run build:dev                      # tests + vite build --mode dev
npm run check-env-bundle -- dev --allow-placeholders
npm run native:dev                     # build:dev + native-web + Env.xcconfig + cap sync (dev ids)
npm run native:prod                    # same for prod
# Android (JDK 21, SDK platform 37): cd android && ./gradlew assembleDebug
# iOS (macOS + Xcode 26.6): npx cap open ios
npm run native:assets                  # regenerate icons/splash (needs sharp)
```

## Sign-in (Google, Apple, email)

- **Native**: `@capgo/capacitor-social-login` returns an ID token, then
  `supabase.auth.signInWithIdToken`. Google uses a nonce: the provider gets the SHA-256 hex and Supabase gets the raw value.
  Apple is iOS only. The Apple name is saved to the profile on the first sign-in if the profile still has a generated name.
- **Web**: unchanged Supabase OAuth for Google; Apple only with `VITE_APPLE_WEB_ENABLED=true`.
- New users still go to `waiting.html` (manual approval). The waiting screen works in the app and
  also offers account deletion.
- Email + password sign-in is unchanged.

Setup (per Supabase project, dev and prod):

1. Google Cloud (the project that owns the current Supabase Google client):
   - Web client: the existing one used by the Supabase Google provider.
   - iOS client for each bundle id.
   - Android OAuth clients (package name + SHA-1 of the upload key **and** of the Play app-signing key).
   Android needs only the Web client id in the app.
2. Supabase → Auth → Providers → Google: add the iOS client ids (and the Web id) to **Authorized
   Client IDs**. Keep the nonce check on.
3. Supabase → Auth → Providers → Apple: enable, with client ids `co.aviz.senders` and
   `co.aviz.senders.dev` (native). For the web, also add a Services ID and its key.
4. Supabase → Auth → URL configuration: add `https://senders.aviz.co.il/**`,
   `https://dev.senders.aviz.co.il/**` and the workers.dev hosts to the redirect URLs.
5. Apple Developer: App IDs `co.aviz.senders` and `co.aviz.senders.dev` with **Sign in with Apple** and
   **Push Notifications**.

## Account deletion (App Store 5.1.1(v), Google Play)

- In the app: Profile → Edit profile → *Delete account*, or the waiting screen. The user types מחק/DELETE.
- Worker `POST /api/account/delete` (user JWT, body `{confirm:"DELETE"}`):
  1. deletes the user's storage files (their folder plus paths from `jump_videos`);
  2. calls RPC `delete_account_data(uuid)` (migration 024, `service_role` only), which removes the rows and the auth user;
  3. returns `409 last_admin` for the last active admin.
- Public page: `/delete-account` (he) and `/en/delete-account`.
- Follow-up: revoke the Apple refresh token on deletion (needs the Apple key in the Worker); not
  implemented yet.

## Report, block, moderation (App Store 1.2)

- Migration 025:
  - tables `reports` and `user_blocks`;
  - `is_blocked_by_me()`;
  - restrictive "Hide blocked users" policies (admins exempt);
  - owner/admin delete policies for comments and spot posts.
- UI:
  - Report buttons on videos (⋯ menu), comments, spot posts, community cards and profiles; Block/Unblock on profiles and videos.
  - Admins see a moderation queue in `admin.html` with these actions:
    - dismiss
    - remove content
    - ban (sets the user status to `disabled`)
- The terms promise review within 24 h: someone has to watch the queue.

## Push notifications (APNs + FCM)

Design:

- **Device**: `@capacitor/push-notifications` (`js/native/push.js`). Only when `VITE_PUSH_ENABLED=true` and
  signed in.
  - Android gets an FCM token. iOS gets an APNs token.
  - The token goes to Worker `POST /api/push/register`.
  - On sign-out the row is deleted and the device unregisters.
- **Worker** (`server/push.js`, `server/fcm.js`, `server/apns.js`):
  - iOS APNs tokens: when the `APNS_*` Worker secrets are set, they are stored raw and sent **directly via
    APNs** (see below). Otherwise they are converted to FCM tokens with the Instance ID `batchImport` API;
  - stores the tokens in `push_tokens` (migration 026; the owner can read and delete their rows);
  - sends Android (and converted iOS) tokens with **FCM HTTP v1**, using an OAuth token signed from
    `FIREBASE_SERVICE_ACCOUNT_JSON`, through the Firebase project in the `FIREBASE_PROJECT_ID` var
    (`wrangler.jsonc`: `senders-aviz`);
  - deletes dead tokens (FCM `UNREGISTERED`, APNs 410 / `BadDeviceToken` / `Unregistered`).
  - Without the service account and without `APNS_*`, every send returns `{skipped:"push_not_configured"}`.

> **Warning: the APNs → FCM conversion uses a legacy endpoint.** `https://iid.googleapis.com/iid/v1:batchImport`
> belongs to the old Instance ID API. Google has deprecated most of the IID API, and this endpoint is not part
> of the FCM HTTP v1 surface. It may already be unavailable for new projects, or it may be switched off without
> notice. If iOS registration fails with `502 apns_import_failed`, use the fallback.
>
> **Fallback: direct APNs** (implemented, `server/apns.js`). Set these three **Worker secrets**:
> `APNS_KEY_ID` (key id of an APNs auth key, team 6JUBUYK73K), `APNS_TEAM_ID` (`6JUBUYK73K`) and `APNS_KEY_P8`
> (the `.p8` contents, either PEM text or base64 of the file like `ASC_KEY_CONTENT`). Then:
> - `/api/push/register` stores the raw APNs token and makes no IID call. The Firebase service account is not needed for iOS.
> - Sends to iOS rows go to `api.push.apple.com` (`api.sandbox.push.apple.com` with `APNS_SANDBOX=true`).
>   They carry `apns-topic` = the row's `app_id`, and an ES256 provider JWT signed with WebCrypto and reused for 40 minutes.
> - Android keeps using FCM.
> - Tokens registered earlier through IID stay FCM tokens and keep going through FCM. After the switch,
>   devices re-register on next launch.
>
> Not verified yet: APNs only accepts HTTP/2. Test it with a real device (TestFlight build + `POST
> /api/push/send`) before relying on it, because a Worker subrequest may not negotiate HTTP/2 with Apple. If
> Apple rejects the connection, the options are a small HTTP/2-capable relay or adding the Firebase iOS SDK
> once a Capacitor 9-compatible plugin exists.
- Why not `@capacitor-firebase/messaging`: its 8.x line pins capacitor-swift-pm 8 and cannot be resolved with
  Capacitor 9 SPM. The iOS app therefore needs no Firebase SDK and no `GoogleService-Info.plist`. CI still accepts that
  secret: it controls whether the iOS build turns push on, and it is placed beside the app for a later
  SDK.
- **Android** needs `google-services.json` in `android/app/` at build time. CI writes it from the secret.
  `build.gradle` applies the plugin only when the file exists.
- **Triggers** (`POST /api/push/webhook`, header `x-push-secret: <PUSH_WEBHOOK_SECRET>`): Supabase
  Database Webhooks (Dashboard → Database → Webhooks, HTTP POST, add the header). Create these three per Supabase project:
  1. `spots` UPDATE: status changed to approved or rejected → the spot's creator
  2. `profiles` UPDATE: status changed to active → the approved user
  3. `jump_video_comments` INSERT → the video's owner (not for their own comment)
  They are not committed as SQL because the secret would end up in the repo.
- **Manual send**: `POST /api/push/send` (admin JWT or `x-push-secret`) with
  `{user_id|user_ids,title,body,url}`.
- Notification URLs must be in-app relative paths (`safeUrl`, `safeTarget`).
- Worker var `APNS_SANDBOX=true` only when testing Xcode debug builds; TestFlight and the App Store use production APNs.
- Firebase project **`senders-aviz`** (project number / sender id `249607581768`) for both environments, with:
  - Android apps `co.aviz.senders` and `co.aviz.senders.dev`;
  - iOS apps for both bundle ids, with the APNs auth key (.p8, team 6JUBUYK73K) uploaded under Cloud Messaging
    (only needed for the IID/FCM path);
  - a service account with the *Firebase Cloud Messaging API Admin* role (its JSON goes into the Worker secret).
- CI writes `android/app/google-services.json` from `GOOGLE_SERVICES_JSON_PROD|_DEV` and
  `ios/App/App/GoogleService-Info.plist` from `GOOGLE_SERVICE_INFO_PLIST_PROD|_DEV` (base64; both files
  are gitignored). It prints only match / NO MATCH for project `senders-aviz` / `249607581768` and the app's
  package or bundle id, and warns on a mismatch.

## Legal and support pages

Static pages in Hebrew and English (`*.html`, `en/*.html`), open without sign-in, generated once and committed:

| Page | URL for the stores |
|---|---|
| Privacy policy | https://senders.aviz.co.il/privacy · https://senders.aviz.co.il/en/privacy |
| Terms of use | https://senders.aviz.co.il/terms · /en/terms |
| Support | https://senders.aviz.co.il/support · /en/support |
| Account deletion | https://senders.aviz.co.il/delete-account · /en/delete-account |

Until the domain is routed, use `https://senders-ops.ilay-zloof.workers.dev/...`. The extensionless URLs
work through Cloudflare's auto-trailing-slash HTML handling. The terms say:

- zero tolerance for objectionable content;
- reports are reviewed within 24 h;
- minimum age 16 (**to be reviewed by Ilay**);
- they reference the safety disclaimer (`safety.html`).

The support email is `VITE_SUPPORT_EMAIL` (placeholder `__SUPPORT_EMAIL__`). The pages also list the Instagram contact @ilay_zloof.

## Indexing

`VITE_NOINDEX` (see `vite.config.js` `robotsPlugin`):

- **dev**: every page keeps `<meta name="robots" content="noindex">`, `_headers` keeps `X-Robots-Tag: noindex`, and
  `robots.txt` allows crawling so crawlers can see the noindex.
- **prod**: the meta tag is removed except on private pages (admin, users, login, waiting, edit-profile, add-spot), the global
  X-Robots-Tag is dropped, and `robots.txt` disallows the private pages.

`deploy-dev.yml` now builds with `npm run build:dev`. `deploy.yml` already builds prod (`vite build`).

**Note:** the production site was fully noindex before this change. The first prod deploy after merge makes it indexable.
The prod workers.dev host would be indexed too until the custom domain is live.

## Domains

`senders.aviz.co.il` and `dev.senders.aviz.co.il` are in the aviz.co.il zone of the Freestyle/Avi Cloudflare account. The
Worker is in the Senders account (`account_id` in `wrangler.jsonc`). A route or custom domain only works from the zone's account, so
`wrangler.jsonc` only has a commented example and the workers.dev deploys stay as they are. Options:

1. Move the Worker to the Avi account.
2. Add a CNAME in the zone pointing to the workers.dev host. This alone does not work for Workers: you need a route in the same account.
3. Ask Cloudflare for a cross-account custom hostname (SSL for SaaS).

Until then, set the repo **variables** `APP_ORIGIN_PROD` / `APP_ORIGIN_DEV` to the workers.dev URLs. The native
CI then builds the apps against them (`VITE_APP_ORIGIN`). Otherwise the app's API calls (account deletion, push
registration, Maps link resolve) go to a domain that does not serve the Worker yet.

## CI (store pipelines)

`android-release.yml` and `ios-release.yml`:

- **Triggers**: push to `dev` (dev app) or `main` (prod app), plus manual dispatch. `paths-ignore` skips changes to docs, markdown,
  `worker.js`, `server/`, `supabase/`, `wrangler.jsonc`, the deploy workflows and the other platform.
- **Concurrency**: per platform and branch; a newer push cancels the running one.
- **`config` job** checks which secrets exist (names only) and emits warnings:
  - no Supabase values → no build (prod: `VITE_SUPABASE_ANON_KEY`; dev: the `_DEV` pair, never prod);
  - no signing secrets → Android debug APK artifact only;
  - no Play service account → no upload;
  - no App Store Connect key → no macOS job;
  - no Google client ids → build with Google sign-in hidden (`check-env-bundle --allow-placeholders`);
  - no Firebase config → `VITE_PUSH_ENABLED=false`.
- **Android**:
  1. Node 24, JDK 21, SDK platform 37.
  2. `bundleRelease` with `-PAPP_ID/-PAPP_LABEL/-PVERSION_CODE/-PVERSION_NAME`.
  3. Upload to Play **internal** track, status completed.
  4. The first upload of each package must be done by hand in Play Console.
- **iOS**:
  1. The ubuntu `web` job builds and uploads `native-web`.
  2. The `macos-26` job uses Xcode **26.6** (pinned) and runs `ios-env-xcconfig`, `cap sync ios`, then `bundle exec fastlane beta`.
  3. fastlane uses automatic cloud signing with the ASC API key; build number = max(latest TestFlight + 1, run number).
  4. The upload goes to internal TestFlight.
  5. App Store Connect records for both bundle ids must exist first.
- **Xcode pin**: from April 2027 App Store uploads need the iOS 27 SDK. Bump `runs-on` and the Xcode path then.

## Cloudflare token check

`.github/workflows/cloudflare-token-check.yml` (manual dispatch, and PRs to `dev` that touch the file) only
makes GET calls with `CLOUDFLARE_API_TOKEN` and prints PASS/FAIL with the HTTP status for each check:

- token verify;
- token details (informational; most tokens lack *API Tokens Read*);
- zone `aviz.co.il` visible, and whether its account equals `CLOUDFLARE_ACCOUNT_ID` (match / no-match only);
- DNS records read;
- Workers Routes read;
- Workers scripts read for the account.

It never prints the token, ids or response bodies, and it never fails the run: the results are in the job
summary. Edit permissions cannot be proven with read-only calls, so the check only covers reads.

## Secrets and values still missing

None of these values are in the repo. "Where" = GitHub repo secrets unless noted.

**Already set in `IlayZloof/Senders`:**

- Android signing and upload: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEY_ALIAS` (`upload`), `ANDROID_KEY_PASSWORD`,
  `ANDROID_STORE_PASSWORD`, `PLAY_SERVICE_ACCOUNT_JSON`.
- App Store Connect: `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_CONTENT` (base64 `.p8`, decoded like fs-admin).
- Cloudflare: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`.
- Web and prod apps: `VITE_ADMIN_EMAIL`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` (prod Supabase).

Apple bundle ids `co.aviz.senders` / `co.aviz.senders.dev` already exist with Sign in with Apple and Push.
`App.entitlements` has `aps-environment` and `com.apple.developer.applesignin`.

| Name | What it is | Source | Where configured | Status |
|---|---|---|---|---|
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` | Prod Supabase URL + anon key | Supabase dashboard → API | GitHub secrets | **Already set** (prod values) |
| `VITE_SUPABASE_URL_DEV`, `VITE_SUPABASE_ANON_KEY_DEV` | Dev Supabase project | New Supabase project (not created yet) | GitHub secrets; also the URL in `config/dev.env` | **Missing**: dev native builds are skipped until set |
| `VITE_GOOGLE_WEB_CLIENT_ID_DEV/_PROD` | Google OAuth Web client id (public) | Google Cloud console (the client used by Supabase's Google provider) | GitHub secrets, or commit into `config/<env>.env` | Missing (optional: Google button hidden) |
| `VITE_GOOGLE_IOS_CLIENT_ID_DEV/_PROD` | Google OAuth iOS client id (public) | Google Cloud console → new iOS client per bundle id | GitHub secrets, or `config/<env>.env` | Missing (optional) |
| (Google Cloud) Android OAuth clients | Package + SHA-1 (upload key and Play app signing) | Google Cloud console | GCP only | Missing |
| `GOOGLE_SERVICES_JSON_DEV/_PROD` | base64 `google-services.json` | Firebase `senders-aviz` → Android app `co.aviz.senders[.dev]` | GitHub secrets | Missing (optional: push off) |
| `GOOGLE_SERVICE_INFO_PLIST_DEV/_PROD` | base64 `GoogleService-Info.plist` (turns iOS push on) | Firebase `senders-aviz` → iOS app | GitHub secrets | Missing (optional: push off) |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Service account JSON (FCM API Admin) on `senders-aviz` | Firebase/GCP IAM | **Worker secret** (`senders-ops` prod, `senders-dev` dev) | Missing |
| `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY_P8` | APNs auth key for direct iOS sending (fallback when IID is unavailable) | developer.apple.com → Keys (team 6JUBUYK73K) | **Worker secrets** | Missing (optional; recommended) |
| `PUSH_WEBHOOK_SECRET` | Random string for the Supabase webhooks | Generate (`openssl rand -hex 32`) | **Worker secret** + header in each Supabase webhook | Missing |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Worker access to Supabase (account deletion, push) | Supabase dashboard → API | **Worker secrets** (both Workers) | Missing |
| `APNS_SANDBOX` (optional var) | `true` for Xcode debug builds | — | Worker var | — |
| `ALLOWED_ORIGINS` (optional var) | Extra CORS origins | — | Worker var | — |
| `FIREBASE_PROJECT_ID` (var) | `senders-aviz` | — | `wrangler.jsonc` vars (committed) | Set |
| `APP_ORIGIN_PROD`, `APP_ORIGIN_DEV` | **Repo variables** (not secrets): API origin for the apps until the domain is live | — | GitHub → Variables | Missing |
| `VITE_SUPPORT_EMAIL` | Support email | Ilay | `config/*.env` (replace `__SUPPORT_EMAIL__`) | Missing |
| `ANDROID_*`, `PLAY_SERVICE_ACCOUNT_JSON`, `ASC_*` | Signing / store upload | — | GitHub secrets | **Already set** |

## Console and human steps (in order)

1. Apply migrations 024, 025 and 026 to the Supabase project, using the usual process and the rollback files beside each. Run
   `supabase/tests/02{4,5,6}_*/run_tests.sh` against a local Postgres first.
2. Set the Worker secrets in the table above. Then create the three Database Webhooks.
3. Apple:
   - App IDs with Sign in with Apple and Push: done.
   - App Store Connect records "Senders" (`co.aviz.senders`) and "Senders Dev" (`co.aviz.senders.dev`), each with an Internal TestFlight group.
   - App Privacy answers matching the privacy page.
4. Google Play:
   - Create both apps.
   - First AAB by hand. Use the signed AAB artifact of a CI run that has the signing secrets, or a local `bundleRelease`. Play rejects debug-signed builds.
   - Data safety form, content rating, target audience 16+, privacy and account-deletion URLs.
5. Firebase projects, Google OAuth clients, Supabase provider settings (see "Sign-in").
6. Choose the support email; review the terms (minimum age, liability wording) and the privacy page.
7. Domain routing (see "Domains") or set the `APP_ORIGIN_*` variables.
8. A 1024 px icon master: the iOS icon is upscaled from 512 px (`scripts/native-assets.mjs`).
