# Senders: website, iOS and Android apps (Firebase + Cloudflare)

Senders ships as a website (Cloudflare Worker + static assets) and as iOS/Android apps built with
Capacitor 9 from the same Vite build. The backend is the same as Freestyle (`fs-admin`):

- **Firebase Auth**: email/password, Google, Apple.
- **Firestore**, guarded by `firestore.rules`.
- A **Cloudflare Worker** for privileged actions, using the Firebase Admin REST APIs with a service account.
- **Cloudflare R2** for media (videos and avatars).

Supabase is no longer used. `migration/` holds the one-time move and the old SQL for reference.

| | dev | prod |
|---|---|---|
| Git branch | `dev` | `main` |
| Bundle id / application id | `co.aviz.senders.dev` | `co.aviz.senders` |
| App name | Senders Dev | Senders |
| Web config | `config/dev.env` | `config/prod.env` |
| App origin (`VITE_APP_ORIGIN`) | https://dev.senders.aviz.co.il | https://senders.aviz.co.il |
| Worker today | senders-dev.ilay-zloof.workers.dev (`wrangler --env dev`) | senders-ops.ilay-zloof.workers.dev |
| Firebase project | **does not exist yet** (`__MISSING_DEV_FIREBASE_*__` placeholders) | `senders-aviz` (number / sender id `249607581768`) |
| R2 bucket (binding `MEDIA`) | `senders-media-dev` (**to create**) | `senders-media-prod` (**to create**) |
| Search engines | noindex | indexable (except private pages) |

**Dev never falls back to prod.**

- The dev web deploy and the dev app builds skip with a warning while `config/dev.env` holds placeholders.
- The dev Worker answers `503 project_not_configured` until `FIREBASE_PROJECT_ID` is set in `wrangler.jsonc` `env.dev`.
- The Worker also refuses a service account whose `project_id` differs from `FIREBASE_PROJECT_ID`
  (`503 project_mismatch`).

## Architecture

```
 browser / Capacitor app
   │  Firebase JS SDK 13 (js/firebase.js)      ─────────►  Firebase Auth (ID tokens)
   │  Firestore reads + owner writes            ─────────►  Firestore (firestore.rules)
   │  fetch /api/* with "Authorization: Bearer <Firebase ID token>"
   ▼
 Cloudflare Worker (worker.js, server/*.js)
   ├─ verifies the ID token (jose, securetoken JWKS, aud/iss = FIREBASE_PROJECT_ID)
   ├─ Firestore / Identity Toolkit REST with FIREBASE_SERVICE_ACCOUNT_JSON (rules do not apply)
   ├─ R2 binding MEDIA: PUT /api/media/upload, GET/HEAD /media/<key> (Range, ETag)
   └─ push: FCM HTTP v1 (Android) + direct APNs (iOS)
```

- **Web bundle in the app.** `vite build --mode dev|prod`, then `scripts/prepare-native-web.mjs` copies
  `dist/` to `native-web/` (Capacitor `webDir`).
  - It leaves out the service worker, the manifest, `_headers`, `_redirects` and source maps.
  - It downscales the spot and hero photos to a maximum edge of 1600 px.
  - It fails above 60 MB.
- **Pages** are loaded from `capacitor://localhost` (iOS) or `https://localhost` (Android), so links
  must use explicit `.html` paths. `js/native/platform.js` provides:
  - `isNative()`;
  - `apiUrl(path)`: the app calls the Worker at `VITE_APP_ORIGIN`;
  - `publicUrl(path)`.
- **Worker CORS** (`worker.js`): `/api/*` allows `DEFAULT_ALLOWED_ORIGINS` (the Capacitor origins, localhost,
  both domains, the workers.dev hosts) plus the Worker var `ALLOWED_ORIGINS`. Methods: GET, POST, PUT, OPTIONS.
- **Local mode.** Without a usable Firebase config (dev today), the client runs on localStorage only,
  as before (`readFirebaseConfig()` returns null).

### Data model (Firestore)

Field names stay snake_case, like the old Supabase columns. Timestamps are written with
`serverTimestamp()` (the rules check `== request.time`), and the client reads them back as ISO strings.

| Collection | Doc id | Who writes | Who reads |
|---|---|---|---|
| `profiles/{uid}` `{display_name, bio, avatar_url, status, is_admin, created_at}` | uid | create: self as `pending`. Update: own name/bio/avatar only. `status` / `is_admin`: Worker | signed-in users |
| `profiles/{uid}/private/authority` `{role: admin\|superadmin}` | `authority` | **Worker only** | owner, admins |
| `accounts/{uid}` `{email, created_at, last_login_at}` | uid | self (email must equal the token's email), Worker | owner, admins |
| `spots` | spot id | approved users create `pending`; admins anything; approve/reject via Worker (push) | approved users see `approved`; the creator and admins see all |
| `admin_notifications` | random | approved users create | admins |
| `experiences`, `jumps`, `spot_posts` (photo ≤ 700 KB), `meetups` | random | approved owner; owner/admin delete | approved users |
| `jump_videos` | uuid | **Worker** (`/api/reels/publish`, `/api/reels/delete`); owner/admin may edit caption/spot | approved users |
| `jump_video_comments` | uuid | **Worker** (`/api/reels/comment`, pushes the owner); owner/admin delete | approved users |
| `jump_video_likes`, `jump_video_saves` | `${video_id}_${uid}` | self (approved) | likes: approved users; saves: owner |
| `reports` | random | any signed-in user creates `open`; admins resolve | reporter, admins |
| `user_blocks` | `${me}_${blocked}` | self | self |
| `invitations`, `audit_log` | random | admins (the Worker also writes audit entries) | admins |
| `push_tokens` | sha256(token) | **Worker only** (`/api/push/register`); owner may delete | owner |

**Accounts and roles:**

- New accounts are `pending`. They only see `waiting.html` until an admin approves them; "approved" = `status == 'active'`.
- `OWNER_EMAILS` (Worker var, verified email) are always `superadmin`.
- The admin role exists only in `private/authority`. `profiles.is_admin` is a display mirror that only the Worker writes.

Indexes: `firestore.indexes.json` (`jump_videos` and `jump_video_saves` by `user_id` + `created_at desc`).

Rules tests: `npm run test:rules`. It starts the Firestore emulator jar directly (Java 21) and runs
`tests/rules/*.emulator.test.js` with `@firebase/rules-unit-testing`.

### Worker API (`server/`)

| Route | Auth | What |
|---|---|---|
| `GET /api/health` | — | `{backend, media, project}` |
| `POST /api/account/bootstrap` | ID token | Creates the `pending` profile + `accounts` doc; owners become active superadmins; marks invitations used |
| `POST /api/account/delete` `{confirm:"DELETE"}` | ID token | Deletes all of the user's data, their R2 files and the Auth user; `409 last_admin` |
| `PUT /api/media/upload?kind=video\|avatar` | approved | Streams the body into R2 (`videos/<uid>/<uuid>.<ext>` ≤ 40 MB, `avatars/<uid>/…` ≤ 2 MB) |
| `POST /api/media/discard` `{key}` | owner | Removes an upload that was never published |
| `POST /api/reels/publish` `{key, spot_id, spot_name, caption}` | approved | Writes `jump_videos/{id}` after `HEAD` of the object |
| `POST /api/reels/delete` `{id}` | owner/admin | Deletes the reel + comments/likes/saves + the R2 file |
| `POST /api/reels/comment` `{video_id, text}` | approved | Writes the comment and pushes the reel's owner |
| `POST /api/admin/users/status` `{user_id, status}` | admin | approve / disable (push on approve, audit, last-admin guard) |
| `POST /api/admin/users/role` `{user_id, admin}` | admin | `private/authority` + mirror, audit |
| `POST /api/admin/users/delete` `{user_id}` | admin | Same deletion as account delete, audited |
| `POST /api/admin/spots/moderate` `{spot_id, action}` | admin | `approved` / `rejected`, push to the creator, audit |
| `POST /api/push/register` | ID token | `push_tokens/{sha256}` |
| `POST /api/push/send` | admin or `x-push-secret` | Manual send |
| `GET/HEAD /media/<key>` | public | R2 read with Range (206), ETag/304, immutable caching |

### Files

| Path | What |
|---|---|
| `capacitor.config.ts` | `SENDERS_ENV=dev\|prod` picks the app id and name; plugin config |
| `config/dev.env`, `config/prod.env` | Public build config per environment (`VITE_*`, including the Firebase web config). Placeholders `__MISSING_*__` |
| `.firebaserc`, `firebase.json`, `firestore.rules`, `firestore.indexes.json` | Firebase project aliases (`prod` = senders-aviz, `dev` = placeholder), rules, indexes, emulator ports |
| `js/firebase.js` | Firebase app/auth/db init (IndexedDB persistence in the app), emulator switch `VITE_FIREBASE_EMULATOR=1` |
| `js/store.js` | Data layer: Firestore + Worker calls (local-mode fallback) |
| `js/native/*.js` | Platform helpers, native sign-in (credentials for `signInWithCredential`), push |
| `server/*.js`, `worker.js`, `wrangler.jsonc` | Worker: auth, Firestore REST, R2 media, admin/reels/account/push |
| `scripts/deploy-firestore-rules.mjs` | Deploys rules + indexes via REST (`npm run deploy-rules -- --project prod`), same as Freestyle |
| `scripts/test-rules.mjs` | Emulator + rules tests |
| `scripts/firebase-config-status.mjs` | Is `config/<env>.env` complete? (CI uses it to skip dev) |
| `scripts/check-env-bundle.mjs` | Fails on secrets in the bundle, on the other environment's values, and (release) on placeholders |
| `scripts/prepare-native-web.mjs`, `ios-env-xcconfig.mjs`, `android-version.mjs`, `native-assets.mjs` | App build helpers |
| `migration/` | One-time Supabase → Firebase/R2 script + runbook (`migration/README.md`), old SQL |
| `ios/App/fastlane`, `ios/App/Gemfile` | TestFlight lane |

## Environments and config

`vite` / `--mode dev` → `config/dev.env`; `vite build` / `--mode prod` → `config/prod.env`. Priority
(highest first): real environment variables, root `.env*` files, `config/<env>.env`. In the client,
values shaped like `__NAME__` count as unset (`configured()` in `js/firebase.js`).

| Key | Meaning |
|---|---|
| `VITE_ENV` | `dev` / `prod` |
| `VITE_APP_ORIGIN` | Public origin: API base in the app, share links, reset continue URL |
| `VITE_FIREBASE_API_KEY`, `_AUTH_DOMAIN`, `_PROJECT_ID`, `_STORAGE_BUCKET`, `_MESSAGING_SENDER_ID`, `_APP_ID` | Public Firebase **web** config (not secrets; protected by rules + authorized domains) |
| `VITE_ADMIN_EMAIL` | Owner email (UI hint only; the Worker's `OWNER_EMAILS` is what counts) |
| `VITE_GOOGLE_WEB_CLIENT_ID` | Google OAuth **Web** client of the Firebase project (native Google sign-in on both platforms) |
| `VITE_GOOGLE_IOS_CLIENT_ID` | Google OAuth **iOS** client (iOS sign-in + URL scheme) |
| `VITE_APPLE_WEB_ENABLED` | `true` shows Sign in with Apple on the website (needs the Apple provider's Services ID in Firebase) |
| `VITE_PUSH_ENABLED` | `true` only in builds that include the Firebase app config (CI sets it) |
| `VITE_SUPPORT_EMAIL` | Support address on the legal pages (`__SUPPORT_EMAIL__` until chosen) |
| `VITE_NOINDEX` | `true` (dev) keeps noindex; `false` (prod) makes public pages indexable |

Never put service-account JSON, private keys (APNs `.p8`), R2 S3 keys, push secrets or signing
material in `config/*.env`. `check-env-bundle` fails if they reach the bundle.

**Dev project not created yet.** The GitHub secrets `GOOGLE_SERVICES_JSON_DEV` /
`GOOGLE_SERVICE_INFO_PLIST_DEV` (`google-services.json` / `GoogleService-Info.plist` for the `.dev` apps)
currently point at **senders-aviz**. Once the dev Firebase project exists, do these together:

- regenerate both files from it;
- fill `config/dev.env`;
- set the `dev` alias in `.firebaserc`;
- set `FIREBASE_PROJECT_ID` in `wrangler.jsonc` `env.dev`.

CI compares both files with `config/<env>.env` and warns on a mismatch.

### Local builds

```sh
npm test                               # unit + Worker tests (rules tests skip without the emulator)
JAVA_HOME=<jdk21> npm run test:rules   # Firestore emulator + rules tests
npm run build:dev                      # tests + vite build --mode dev
npm run check-env-bundle -- dev --allow-placeholders
npm run native:dev                     # build:dev + native-web + Env.xcconfig + cap sync (dev ids)
npm run native:prod                    # same for prod
# Android (JDK 21, SDK platform 37): cd android && ./gradlew assembleDebug
# iOS (macOS + Xcode 26.6): npx cap open ios
```

## Sign-in (Firebase Auth: email, Google, Apple)

- **Native**: the same pattern as Freestyle.
  - `@capgo/capacitor-social-login` returns an ID token.
  - `js/native/auth.js` builds a Firebase credential: `GoogleAuthProvider.credential(idToken)` for Google, or
    `OAuthProvider('apple.com').credential({idToken, rawNonce})` for Apple. Apple gets the SHA-256 of a random nonce.
  - `signInWithCredential` signs in.
  - Apple is iOS only. The Apple name is saved on the first sign-in if the profile still has a generated name.
- **Web**: `signInWithPopup`, falling back to `signInWithRedirect` when the popup is blocked
  (`completeRedirectSignIn()` on login.html). Apple only with `VITE_APPLE_WEB_ENABLED=true`.
- **Email + password**: `createUserWithEmailAndPassword` / `signInWithEmailAndPassword`.
  - Password reset is `sendPasswordResetEmail`, with continue URL `<origin>/login.html`.
  - If the action URL in the Firebase templates is set to `https://<site>/login.html`, the reset happens in
    the app's own form (`?mode=resetPassword&oobCode=`). Otherwise it happens on Firebase's hosted page.
- **After any sign-in**, `/api/account/bootstrap` creates the `pending` profile. New users go to
  `waiting.html` until approved.

Setup per Firebase project:

1. Authentication → Sign-in method:
   - Enable Email/Password, Google and Apple.
   - Apple: Services ID + key for the web. Native iOS needs only the bundle ids.
2. Authentication → Settings → Authorized domains: the site domains and the workers.dev hosts.
3. Google Cloud (same project):
   - The Web client is created by Firebase. Its id is `VITE_GOOGLE_WEB_CLIENT_ID`.
   - Create an iOS client per bundle id.
   - Create Android clients (package + SHA-1 of the upload key **and** of the Play app-signing key).
4. Apple Developer: App IDs `co.aviz.senders` and `co.aviz.senders.dev` with Sign in with Apple and Push: done.

## Account deletion (App Store 5.1.1(v), Google Play)

- In the app: Profile → Edit profile → *Delete account*, or the waiting screen. The user types מחק/DELETE.
- Apple accounts on iOS are first re-authenticated with Apple. The authorization code is revoked with
  `revokeAccessToken` (the same as Freestyle), so the app disappears from the user's Apple ID settings.
- Worker `POST /api/account/delete` (`server/account.js` `deleteUserData`):
  - Deletes the user's R2 prefixes (`videos/<uid>/`, `avatars/<uid>/`).
  - Deletes their reels with all comments/likes/saves, and their comments/likes/saves on other reels.
  - Deletes their experiences, jumps, spot posts, meetups, push tokens, reports and blocks (both directions).
  - Detaches shared records instead of deleting them: `spots.created_by`, notifications, invitations,
    report reviewer/target and audit ids are set to null.
  - Removes `private/authority`, `accounts` and `profiles`, then deletes the Firebase Auth user.
  - The last active admin gets `409 last_admin`.
- Public page: `/delete-account` (he) and `/en/delete-account`.

## Report, block, moderation (App Store 1.2)

- Reports go to `reports` (create-only for users; admins resolve with `actioned` / `dismissed`).
- Blocks are `user_blocks/{me}_{blocked}`. Blocked users' reels, comments and posts are filtered out on the client.
- Admin moderation queue in `admin.html`: dismiss, remove content, ban (status `disabled` via the Worker).
- The terms promise review within 24 h: someone has to watch the queue.

## Push notifications (FCM HTTP v1 + direct APNs)

- **Device**: `@capacitor/push-notifications` (`js/native/push.js`), active only when `VITE_PUSH_ENABLED=true` and the user is signed in.
  - Android → FCM token. iOS → APNs token.
  - Both go to `POST /api/push/register`, which stores `push_tokens/{sha256(token)}`.
  - On sign-out the client deletes its doc and unregisters.
- **Worker** (`server/push.js`, `server/fcm.js`, `server/apns.js`):
  - iOS tokens are sent **directly via APNs** when `APNS_KEY_ID` / `APNS_TEAM_ID` / `APNS_KEY_P8` are set.
    - Key id `MWRK5JWLRC`, team `6JUBUYK73K`. The `.p8` is held by DA.
    - Otherwise iOS tokens are converted with the legacy IID `batchImport` (deprecated; may stop working).
  - Android uses FCM HTTP v1 with an OAuth token from `FIREBASE_SERVICE_ACCOUNT_JSON`.
  - Dead tokens are deleted.
- **Triggers** (formerly Supabase webhooks) are direct calls in the Worker after the action:
  - spot approved / rejected → creator;
  - account approved → user;
  - new reel comment → reel owner.
- **Manual**: `POST /api/push/send` (admin token or `x-push-secret: PUSH_WEBHOOK_SECRET`).
- **APNs needs HTTP/2.** Verify with a TestFlight build before relying on it.
- `APNS_SANDBOX=true` only for Xcode debug builds.
- **Android** needs `google-services.json` at build time; CI writes it from the secret.
- **iOS** needs no Firebase SDK.
  `@capacitor-firebase/messaging` 8.x cannot be resolved with Capacitor 9 SPM.

## Media (Cloudflare R2)

- **Binding `MEDIA`**: `senders-media-prod` (prod) and `senders-media-dev` (`env.dev`). The Worker needs no R2 keys.
- **Upload**: `PUT /api/media/upload?kind=video|avatar` with the ID token. The Worker chooses the key.
  A reel is published only after the object exists (`/api/reels/publish`). Cancelled or failed publishes are discarded.
- **Read**: `GET/HEAD /media/<key>` (public), served by the Worker with Range support (iOS video seeking),
  ETag/304 and long-lived caching.
  - The optional var `MEDIA_PUBLIC_BASE` (e.g. an R2 custom domain) changes the stored URLs.
  - `run_worker_first` includes `/media/*`.
- Spot-post photos stay data URLs in Firestore (≤ 700 KB, enforced by the rules).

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

`deploy-dev.yml` builds with `npm run build:dev`, `deploy.yml` with `npm run build:prod`.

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

## CI

**Web deploys** (`deploy.yml` on `main`, `deploy-dev.yml` on `dev`):

1. `npm run build:<env>` (tests + `vite build --mode <env>`, using the committed `config/<env>.env`; no secrets).
2. `check-env-bundle <env>`.
3. Deploy the Worker. Prod uses `wrangler deploy`; dev uses `--env dev`.
4. **Firestore rules + indexes** run as an opt-in job:
   - It runs when the repo variable `DEPLOY_FIRESTORE_RULES_PROD` / `_DEV` is `true` and uses the secret
     `FIREBASE_SERVICE_ACCOUNT_PROD` / `_DEV` (the same as Freestyle).
   - Without the secret it only warns.
   - `deploy-dev.yml` skips everything, with a warning, while `config/dev.env` has placeholders.

**Store pipelines** (`android-release.yml`, `ios-release.yml`):

- **Triggers**: push to `dev` (dev app) or `main` (prod app), plus manual dispatch.
  - `paths-ignore` skips docs, markdown, `worker.js`, `server/`, `migration/`, the rules/indexes,
    `wrangler.jsonc`, the deploy workflows and the other platform.
- **`config` job** (no secrets needed for Firebase): `scripts/firebase-config-status.mjs <env>`.
  - If `config/<env>.env` still has `__MISSING_` Firebase values → **no build**, with a warning. This is dev today, and it never falls back to prod.
  - No signing secrets → Android debug APK only.
  - No Play service account → no upload.
  - No ASC key → no macOS job.
  - No Google client ids → Google button hidden.
  - No `GOOGLE_SERVICES_JSON_*` / `GOOGLE_SERVICE_INFO_PLIST_*` → `VITE_PUSH_ENABLED=false`.
- **Firebase file check**: the decoded Firebase app files are compared with `config/<env>.env`
  (project id + sender id) and the package / bundle id. Only match / NO MATCH is printed.
- **Android**:
  1. Node 24, JDK 21, SDK 37.
  2. `bundleRelease`.
  3. Upload to the Play **internal** track. The first upload of each package is done by hand.
- **iOS**:
  1. The ubuntu `web` job builds `native-web`.
  2. The `macos-26` job uses Xcode **26.6** and runs `ios-env-xcconfig`, `cap sync ios`, then `fastlane beta`.
  3. The build goes to internal TestFlight.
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

## Secrets and access

None of these values are in the repo. The Firebase **web** config is public and committed in `config/*.env`.

| Name | What | Source | Where configured | Status |
|---|---|---|---|---|
| `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `ANDROID_STORE_PASSWORD` | Android upload key + passwords | Upload keystore | GitHub secrets | **Set** |
| `PLAY_SERVICE_ACCOUNT_JSON` | Play Developer API upload | Play Console → API access | GitHub secret | **Set** |
| `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_CONTENT` | App Store Connect API key (base64 `.p8`) | App Store Connect → Keys | GitHub secrets | **Set** |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Worker deploy | Cloudflare | GitHub secrets | **Set** (token also needs R2 bucket binding rights) |
| `GOOGLE_SERVICES_JSON_PROD` / `_DEV` | base64 `google-services.json` (Android push) | Firebase → Android apps | GitHub secrets | Missing. **`_DEV` must come from the dev project** (today it would be senders-aviz) |
| `GOOGLE_SERVICE_INFO_PLIST_PROD` / `_DEV` | base64 `GoogleService-Info.plist` (turns iOS push on) | Firebase → iOS apps | GitHub secrets | Missing. Same dev note |
| `FIREBASE_SERVICE_ACCOUNT_PROD` / `_DEV` | Service-account JSON for the rules deploy | Firebase → Service accounts (roles: Firebase Rules Admin, Cloud Datastore Index Admin) | GitHub secrets | Missing (rules job warns) |
| `DEPLOY_FIRESTORE_RULES_PROD` / `_DEV` | `true` turns the rules job on | — | GitHub **variables** | Missing (off) |
| `VITE_GOOGLE_WEB_CLIENT_ID_*`, `VITE_GOOGLE_IOS_CLIENT_ID_*` | Google OAuth client ids (public) | Google Cloud of the Firebase project | GitHub secrets, or commit into `config/<env>.env` | Missing (Google button hidden in the app) |
| `APP_ORIGIN_PROD`, `APP_ORIGIN_DEV` | API origin for the apps until the domain is live | — | GitHub **variables** | Missing |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Worker admin access: Firestore, Auth admin, FCM (roles: Cloud Datastore User, Firebase Authentication Admin, Firebase Cloud Messaging API Admin) | Firebase → Service accounts of **the same project** as `FIREBASE_PROJECT_ID` | **Worker secret** (`senders-ops`, `senders-dev`) | Missing → `/api/*` returns 503 `not_configured` |
| `PUSH_WEBHOOK_SECRET` | `x-push-secret` for internal sends | `openssl rand -hex 32` | Worker secret | Missing (optional) |
| `APNS_KEY_ID` = `MWRK5JWLRC`, `APNS_TEAM_ID` = `6JUBUYK73K`, `APNS_KEY_P8` | Direct APNs | Apple Developer → Keys. **The `.p8` is held by DA** | Worker secrets | Missing (`.p8`) |
| `FIREBASE_PROJECT_ID` | `senders-aviz` (prod); `""` in `env.dev` until the dev project exists | — | `wrangler.jsonc` vars | Prod set; dev **missing** |
| `OWNER_EMAILS` | Always-superadmin emails | — | `wrangler.jsonc` vars | Set |
| `MEDIA` → `senders-media-prod` / `senders-media-dev` | R2 bucket bindings | Cloudflare R2 | `wrangler.jsonc` | **Buckets not created** (`wrangler r2 bucket create …`) |
| `MEDIA_PUBLIC_BASE`, `ALLOWED_ORIGINS`, `APNS_SANDBOX` | Optional Worker vars | — | `wrangler.jsonc` / dashboard | Optional |
| `VITE_FIREBASE_*` (dev) | Dev web config | New dev Firebase project | `config/dev.env` (public) | **Missing** (placeholders) |
| `VITE_SUPPORT_EMAIL` | Support email | Ilay | `config/*.env` | Missing |
| Migration-only: `SUPABASE_DB_URL` (or `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`), `FIREBASE_SERVICE_ACCOUNT_FILE`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | One-time migration | Supabase / Firebase / Cloudflare R2 API token | Local shell of whoever runs `migration/migrate.mjs`; never CI | Missing (delete the R2 token afterwards) |
| Old `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` | No longer read | — | GitHub secrets | Delete after the cutover |

## Blockers (in order)

1. **Dev Firebase project.** Create it, then fill `config/dev.env`, `.firebaserc` (`dev`), `wrangler.jsonc` `env.dev`
   `FIREBASE_PROJECT_ID`, and regenerate the dev `google-services.json` / `GoogleService-Info.plist`.
   Until then dev web/app builds are skipped.
2. **R2 buckets** `senders-media-prod` and `senders-media-dev` do not exist. The Worker deploy fails
   on the missing binding until they are created.
3. **Worker secrets** `FIREBASE_SERVICE_ACCOUNT_JSON` (each Worker, matching its project), and the
   APNs `.p8` (held by DA) for iOS push.
4. **Firebase Auth providers** on senders-aviz:
   - Email/Password, Google, and Apple (Services ID + key for the web);
   - authorized domains;
   - the password-reset action URL.
5. **Rules + indexes** deployed to senders-aviz (`DEPLOY_FIRESTORE_RULES_PROD=true` + `FIREBASE_SERVICE_ACCOUNT_PROD`,
   or `npm run deploy-rules -- --project prod` locally).
6. **Migration**: `migration/README.md` (dry run, migrate, `auth:import`, verification) during a short write freeze.
7. Google OAuth client ids (web + iOS per bundle id, Android SHA-1s). Until then the app hides the Google button.
8. Domain routing (see "Domains") or the `APP_ORIGIN_*` variables. Support email, terms review, 1024 px icon master.

**Note:** the account-deletion endpoint can't be checked end to end until blockers 2–4 are done.
