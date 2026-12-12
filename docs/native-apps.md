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
| Worker | `senders-dev` (`wrangler --env dev`) | `senders-ops` |
| Site + app origin (`VITE_APP_ORIGIN`) | https://senders-dev.ilay-zloof.workers.dev | https://senders-ops.ilay-zloof.workers.dev |
| Custom domain | none (see "Domains") | none (see "Domains") |
| Firebase project | `senders-aviz-dev` (number / sender id `1080770441179`) | `senders-aviz` (number / sender id `249607581768`) |
| Firestore / Auth | Firestore `eur3`; Auth: Email, Google, Apple | Firestore `eur3`; Auth: Email, Google, Apple |
| `.firebaserc` alias, `wrangler.jsonc` `FIREBASE_PROJECT_ID` | `dev` → `senders-aviz-dev`, `env.dev` | `prod` → `senders-aviz`, top level |
| App Store Connect | `co.aviz.senders.dev` | `co.aviz.senders`, app id `6846501258` |
| R2 bucket (binding `MEDIA`) | `senders-media-dev` (**to create**) | `senders-media-prod` (**to create**) |
| Search engines | noindex | indexable (except private pages) |

**Dev never falls back to prod.**

- The dev web deploy and the dev app builds skip with a warning if `config/dev.env` ever holds `__MISSING_` placeholders again.
- A Worker with an empty `FIREBASE_PROJECT_ID` answers `503 project_not_configured`.
- The rules deploy script refuses a service account whose `project_id` is not the target project.
- CI fails if `google-services.json` / `GoogleService-Info.plist` belong to the wrong project or app.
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
  the two workers.dev hosts) plus the Worker var `ALLOWED_ORIGINS`. Methods: GET, POST, PUT, OPTIONS.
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
- Auto-approved owners (`js/owners.js` = `isOwnerEmail()` in `firestore.rules` = Worker `AUTO_APPROVE_EMAILS`;
  `tests/owners.test.js` keeps the lists equal): with a verified email the app creates their profile `active`, or
  flips their own `pending` profile to `active` (status only; rules allow nothing else). Works without the Worker.
  The admin role stays server-only.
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
| `config/dev.env`, `config/prod.env` | Public build config per environment (`VITE_*`: Firebase web config, Google client ids). Complete for both; `__MISSING_*__` would mean "not configured" |
| `.firebaserc`, `firebase.json`, `firestore.rules`, `firestore.indexes.json` | Firebase project aliases (`prod` = senders-aviz, `dev` = senders-aviz-dev), rules, indexes, emulator ports |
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
| `ios/App/fastlane`, `ios/App/Gemfile` | TestFlight lane (manual signing, read-only profile; "iOS signing in CI") |
| `scripts/check-ios-signing-guard.rb` | Fails CI if the Fastfile could create certificates or profiles (copied from Freestyle) |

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

### Native Firebase files (`google-services.json`, `GoogleService-Info.plist`)

Never committed (`.gitignore`). CI writes them from base64 GitHub secrets and deletes the iOS one at the end of the job:

| File | Secret (prod / dev) | Firebase app | Used for |
|---|---|---|---|
| `android/app/google-services.json` | `GOOGLE_SERVICES_JSON_PROD` / `_DEV` | Android app `co.aviz.senders` in senders-aviz / `co.aviz.senders.dev` in senders-aviz-dev | FCM push (the google-services plugin is applied only if the file exists) |
| `ios/App/App/GoogleService-Info.plist` | `GOOGLE_SERVICE_INFO_PLIST_PROD` / `_DEV` | iOS app `co.aviz.senders` / `co.aviz.senders.dev` | Not read today (push goes through APNs); its presence turns `VITE_PUSH_ENABLED` on |

Freestyle commits neither file either (its `build.gradle` applies the google-services plugin only if the file exists); Senders keeps that "not in git" rule.
CI checks each decoded file: prod must be `senders-aviz` / `249607581768`, dev `senders-aviz-dev` / `1080770441179` (and equal to
`config/<env>.env`), with the package / bundle id of the build. Only match / NO MATCH is printed; a mismatch fails the job.
Without the secret the app is built without push (warning).
Create a file: `base64 -i google-services.json | gh secret set GOOGLE_SERVICES_JSON_DEV` (same for the others).

### Local builds

```sh
npm test                               # unit + Worker tests (rules tests skip without the emulator)
JAVA_HOME=<jdk21> npm run test:rules   # Firestore emulator + rules tests
npm run build:dev                      # tests + vite build --mode dev
npm run check-env-bundle -- dev         # strict: secrets, prod values or __MISSING_ placeholders fail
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
2. Authentication → Settings → Authorized domains (hostnames only, no scheme or port):

   | senders-aviz (prod) | senders-aviz-dev (dev) |
   |---|---|
   | `senders-ops.ilay-zloof.workers.dev` | `senders-dev.ilay-zloof.workers.dev` |
   | `localhost` (default entry, keep it) | `localhost` (default entry, keep it) |
   | `senders-aviz.firebaseapp.com`, `senders-aviz.web.app` (default) | `senders-aviz-dev.firebaseapp.com`, `senders-aviz-dev.web.app` (default) |

   The apps (`capacitor://localhost` on iOS, `https://localhost` on Android) need **nothing extra**: the list holds
   hostnames, so `localhost` covers both schemes, and native sign-in uses `signInWithCredential`, which does not check
   authorized domains at all (only popup/redirect sign-in and email action links do). Don't remove `localhost`.
3. Google Cloud (same project):
   - The Web client is created by Firebase. Its id is `VITE_GOOGLE_WEB_CLIENT_ID`.
   - Create an iOS client per bundle id.
   - Create Android clients (package + SHA-1 of the upload key **and** of the Play app-signing key).
     **Open:** the Play app-signing SHA-1 is not yet on the Android OAuth clients, so Google sign-in fails on
     Play-installed builds (debug / upload-key builds work).
4. Apple Developer: App IDs `co.aviz.senders` and `co.aviz.senders.dev` with Sign in with Apple and Push: done.

Done in both projects: Email/Password, Google and Apple enabled; web + iOS client ids are in `config/<env>.env`.

## Account deletion (App Store 5.1.1(v), Google Play)

- In the app: Edit profile → *Settings* → *Delete account* (also in the ☰ menu: Settings), confirmation dialog where
  the user types מחק/DELETE. The waiting screen only shows the message and sign-out; pending accounts use the
  public delete-account page.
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
- **APNs** is configured in both Firebase projects (Cloud Messaging → Apple app configuration).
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
| Privacy policy | https://senders-ops.ilay-zloof.workers.dev/privacy · https://senders-ops.ilay-zloof.workers.dev/en/privacy |
| Terms of use | https://senders-ops.ilay-zloof.workers.dev/terms · /en/terms |
| Support | https://senders-ops.ilay-zloof.workers.dev/support · /en/support |
| Account deletion | https://senders-ops.ilay-zloof.workers.dev/delete-account · /en/delete-account |

If a custom domain is added later, update these URLs in App Store Connect and Play Console. The extensionless URLs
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
The prod workers.dev host is the indexed site (there is no custom domain).

## Domains

There is **no custom domain in DNS**. Both environments are served from workers.dev, and every origin points
there: `config/<env>.env` `VITE_APP_ORIGIN`, the Worker CORS list (`worker.js` `DEFAULT_ALLOWED_ORIGINS`), the
Firebase authorized domains, the store URLs of the legal pages and the GitHub environment URLs.

| | dev | prod |
|---|---|---|
| Origin | https://senders-dev.ilay-zloof.workers.dev | https://senders-ops.ilay-zloof.workers.dev |

**Custom domain later.** The Worker lives in the Senders Cloudflare account (`account_id` in `wrangler.jsonc`); a route
or custom domain only works from the account that holds the zone. When a domain exists: add a `routes` entry in
`wrangler.jsonc`, set `VITE_APP_ORIGIN` in `config/<env>.env`, add the origin to `ALLOWED_ORIGINS` (or
`DEFAULT_ALLOWED_ORIGINS`), add it to the Firebase authorized domains, and update the store URLs. The repo variables
`APP_ORIGIN_PROD` / `APP_ORIGIN_DEV` can override the app's origin in the native CI without a commit.

## CI

**Web deploys** (`deploy.yml` on `main`, `deploy-dev.yml` on `dev`):

1. `npm run build:<env>` (tests + `vite build --mode <env>`, using the committed `config/<env>.env`; no secrets).
2. `check-env-bundle <env>`.
3. Deploy the Worker. Prod uses `wrangler deploy`; dev uses `--env dev`.
4. **Firestore rules + indexes** run as an opt-in job:
   - It runs when the repo variable `DEPLOY_FIRESTORE_RULES_PROD` / `_DEV` is `true` and uses the secret
     `FIREBASE_SERVICE_ACCOUNT_PROD` / `_DEV` (the same as Freestyle).
   - Without the secret it only warns.
   - `deploy-dev.yml` skips everything, with a warning, if `config/dev.env` has placeholders.
5. The bundle check is strict on both (no `--allow-placeholders`).

**Store pipelines** (`android-release.yml`, `ios-release.yml`):

- **Triggers, Android**: push to `dev` (dev app) or `main` (prod app), plus manual dispatch.
  - `paths-ignore` skips docs, markdown, `worker.js`, `server/`, `migration/`, the rules/indexes,
    `wrangler.jsonc`, the deploy workflows and the other platform.
- **Triggers, iOS** (same as Freestyle): every push to `main` (prod); a push to any other branch only when the
  head commit message contains `[ios]` (dev); manual dispatch with input `env` = `prod` (default) or `dev`, built
  from the chosen ref. Other pushes skip all jobs (no runner minutes). No `paths-ignore`.
- **`config` job** (no secrets needed for Firebase): `scripts/firebase-config-status.mjs <env>`.
  - If `config/<env>.env` has `__MISSING_` Firebase values → **no build**, with a warning. It never falls back to prod.
  - No signing secrets → Android debug APK only.
  - No Play service account → no upload.
  - Any of `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_CONTENT`, `IOS_DIST_CERT_P12_BASE64`, `IOS_DIST_CERT_PASSWORD`
    missing → warning, no macOS job (the run stays green).
  - No `GOOGLE_SERVICES_JSON_*` / `GOOGLE_SERVICE_INFO_PLIST_*` → `VITE_PUSH_ENABLED=false`.
- **Firebase file check**: see "Native Firebase files" (fails on the wrong project or app).
- **Bundle check**: strict `check-env-bundle <env>` in both pipelines.
- **Android**:
  1. Node 24, JDK 21, SDK 37.
  2. `bundleRelease`.
  3. Upload to the Play **internal** track. The first upload of each package is done by hand.
- **iOS**:
  1. The ubuntu `web` job builds `native-web`.
  2. The `macos-26` job uses Xcode **26.6** and runs `ios-env-xcconfig`, `cap sync ios`, the signing guard, then `fastlane beta`.
  3. `upload_to_testflight` with `skip_waiting_for_build_processing` (set `SKIP_WAITING=false` to wait); the
     Internal group gets it after Apple's processing.
  4. Build number = max(latest TestFlight build + 1, `GITHUB_RUN_NUMBER`), so it always grows.
- **Xcode pin**: from April 2027 App Store uploads need the iOS 27 SDK. Bump `runs-on` and the Xcode path then.

## iOS signing in CI (Apple Distribution, read-only)

Same design as Freestyle (fs-ios-signing, commit 5604069). Cloud-managed automatic signing (`xcodebuild -allowProvisioningUpdates` with the API key) made every fresh macOS runner create a new "Apple Development: Created via API" certificate until team 6JUBUYK73K hit Apple's certificate limit and archives failed. Senders shares that team, so its CI signs manually too and can never create a certificate or a profile:

- **Certificate.** One Apple Distribution certificate, created once by a human, is stored as `IOS_DIST_CERT_P12_BASE64` / `IOS_DIST_CERT_PASSWORD`. The lane (`ios/App/fastlane/Fastfile`) imports it into a temporary keychain under `RUNNER_TEMP` with a random password and deletes the keychain and the temp files at the end, even on failure.
- **Profile.** `get_provisioning_profile` (sigh) with `readonly: true` downloads the existing App Store profile for the build's bundle id. If there is no valid one for that certificate, the lane fails with a message that a human must create it.
- **Build.** Only the App target (Release) is set to manual signing with `Apple Distribution` and that profile (`update_code_signing_settings`, in the runner's checkout only; the SPM package targets are untouched). `build_app` exports `app-store` with `signingStyle: manual`, without `-allowProvisioningUpdates` and without any App Store Connect auth flags, so Xcode does not contact Apple. The API key is used only by sigh and TestFlight.
- **Guard.** Before fastlane, `scripts/check-ios-signing-guard.rb` fails the job if the Fastfile contains `-allowProvisioningUpdates`, automatic signing, `cert` / `get_certificates`, `register_devices`, `produce`, or `match` / `sigh` without `readonly: true`.
- The existing Apple Development certificates are left as they are (not revoked). CI does not use them.

**One-time setup (a human, on any machine with openssl):**

1. Key and CSR: `openssl genrsa -out dist.key 2048` and `openssl req -new -key dist.key -out dist.csr -subj "/emailAddress=<account email>/CN=AVIZ Distribution/C=IL"`.
2. developer.apple.com > Certificates > + > **Apple Distribution**, upload `dist.csr`, download `distribution.cer`.
3. `.p12`: `openssl x509 -inform DER -in distribution.cer -out dist.pem`, then `openssl pkcs12 -export -legacy -inkey dist.key -in dist.pem -name "Apple Distribution" -out dist.p12` with a strong password (`-legacy` so macOS `security import` can read it).
4. Secrets: `base64 -i dist.p12 | gh secret set IOS_DIST_CERT_P12_BASE64 --repo <senders repo>` and `gh secret set IOS_DIST_CERT_PASSWORD --repo <senders repo>`. Then delete `dist.key`, `dist.p12` and `dist.pem` locally, or keep them only in a password manager.
5. developer.apple.com > Profiles > + > **App Store Connect** (distribution), one for `co.aviz.senders.dev` and one for `co.aviz.senders`, each with this Apple Distribution certificate. Create them again when the certificate is renewed (yearly) or when the App ID's capabilities change.

**Alternative.** fastlane `match` with `readonly: true` and the certificate and profiles in a private git repo (encrypted) does the same job with more moving parts (a repo, a passphrase and a deploy key as extra secrets). It is worth it only when more apps or more machines share the certificate; with two bundle ids, two secrets and two hand-made profiles are simpler.

**Senders specifics.** Freestyle and Senders are in the same team (6JUBUYK73K), so one Apple
Distribution certificate can serve both: the Senders `IOS_DIST_CERT_*` secrets may hold the same `.p12` as Freestyle's
(no new certificate needed; the team's certificate limit is the reason to reuse it). The App Store profiles must include the App IDs' capabilities
(Push Notifications, Sign in with Apple), otherwise the export fails on the entitlements. Until the two secrets
and both profiles exist, `ios-release.yml` skips the macOS job with a warning.

## Owners and admins

**Auto-approve at sign-up (owners).** A verified owner email is `active` from the first sign-in, without an admin
and without the Worker. The list exists in three places that must stay equal (`tests/owners.test.js` fails otherwise):

| Where | What |
|---|---|
| `js/owners.js` `OWNER_EMAILS` | The **single client list** (no other client file hardcodes it) |
| `firestore.rules` `isOwnerEmail()` | The enforcing copy, marked `OWNER AUTO-APPROVE LIST (rules copy)` |
| `wrangler.jsonc` `AUTO_APPROVE_EMAILS` (top level = prod, `env.dev`) | Worker bootstrap: verified owner → `active` |

`wrangler.jsonc` `OWNER_EMAILS` (both envs) is separate: verified emails that are always `superadmin`.

To add an owner:

1. Add the email to `js/owners.js`, to the list in `firestore.rules` `isOwnerEmail()`, and to `AUTO_APPROVE_EMAILS`
   in both envs of `wrangler.jsonc` (and to `OWNER_EMAILS` if they must be superadmin; the test pins that list too,
   update it).
2. `npm test`.
3. Deploy the rules: push a commit whose head message contains `[rules]` (`firestore-rules.yml`), or
   `npm run deploy-rules -- --project dev|prod`.
4. The Worker vars go out with the next Worker deploy (push to `dev` / `main`).

**Approving existing accounts (`scripts/approve-owners.mjs`).** For accounts that already exist (e.g. after the
migration). Edit the lists, one email per line, `#` starts a comment:

- `ops/approve-emails.txt`: set `profiles/{uid}.status = 'active'`.
- `ops/admin-emails.txt`: also `is_admin = true` and `private/authority.role = 'superadmin'` (admins are approved too).

Then push a commit whose **head** commit message contains `[approve-owners]`. `.github/workflows/approve-owners.yml`
runs the script for prod and dev (secrets `FIREBASE_SERVICE_ACCOUNT_PROD` / `_DEV`; manual dispatch works too).
The script is idempotent, only touches the listed users, never creates a document (a missing profile or
authority doc is skipped and logged) and logs uids and status/role changes only, no emails. Locally:
`SA_JSON="$(cat sa.json)" node scripts/approve-owners.mjs --project dev --dry-run`.

## Secrets and access

None of these values are in the repo. The Firebase **web** config and the Google OAuth client ids are public and
committed in `config/*.env`.

GitHub secrets that **exist** today (Dec 2026): `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`,
`ANDROID_STORE_PASSWORD`, `ASC_ISSUER_ID`, `ASC_KEY_CONTENT`, `ASC_KEY_ID`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`,
`FIREBASE_SERVICE_ACCOUNT_DEV`, `FIREBASE_SERVICE_ACCOUNT_PROD`, `PLAY_SERVICE_ACCOUNT_JSON`, `VITE_ADMIN_EMAIL`,
`VITE_SUPABASE_ANON_KEY`, `VITE_SUPABASE_URL`.

| Name | What | Source | Where configured | Status |
|---|---|---|---|---|
| `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `ANDROID_STORE_PASSWORD` | Android upload key + passwords | Upload keystore | GitHub secrets | **Set** |
| `PLAY_SERVICE_ACCOUNT_JSON` | Play Developer API upload | Play Console → API access | GitHub secret | **Set** |
| `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_CONTENT` | App Store Connect API key (base64 `.p8`): read-only profile download + TestFlight | App Store Connect → Keys | GitHub secrets | **Set** |
| `IOS_DIST_CERT_P12_BASE64`, `IOS_DIST_CERT_PASSWORD` | Apple Distribution certificate + key (`.p12`, base64) and its password | "iOS signing in CI" one-time setup (may be Freestyle's `.p12`, same team) | GitHub secrets | **Missing** → iOS job skipped with a warning |
| App Store profiles for `co.aviz.senders` / `co.aviz.senders.dev` | Distribution profiles with that certificate | developer.apple.com → Profiles (a human) | Apple | **Not confirmed** (lane fails with a clear message if missing) |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Worker deploy | Cloudflare | GitHub secrets | **Set** (token also needs R2 bucket binding rights) |
| `FIREBASE_SERVICE_ACCOUNT_PROD` / `_DEV` | Raw service-account JSON for the rules deploy, of senders-aviz / senders-aviz-dev (the script refuses another project) | Firebase → Service accounts (roles: Firebase Rules Admin, Cloud Datastore Index Admin) | GitHub secrets | **Set** |
| `DEPLOY_FIRESTORE_RULES_PROD` / `_DEV` | `true` turns the rules job on (like Freestyle) | — | GitHub **variables** | Off unless set to `true` |
| `GOOGLE_SERVICES_JSON_PROD` / `_DEV` | base64 `google-services.json` (Android push), from senders-aviz / senders-aviz-dev | Firebase → Android apps | GitHub secrets | **Missing** (apps built without push) |
| `GOOGLE_SERVICE_INFO_PLIST_PROD` / `_DEV` | base64 `GoogleService-Info.plist` (turns iOS push on), from senders-aviz / senders-aviz-dev | Firebase → iOS apps | GitHub secrets | **Missing** (apps built without push) |
| `APP_ORIGIN_PROD`, `APP_ORIGIN_DEV` | Optional override of the apps' API origin (default: `config/<env>.env`, the workers.dev URLs) | — | GitHub **variables** | Not set (not needed) |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Worker admin access: Firestore, Auth admin, FCM (roles: Cloud Datastore User, Firebase Authentication Admin, Firebase Cloud Messaging API Admin) | Firebase → Service accounts of **the same project** as `FIREBASE_PROJECT_ID` | **Worker secret** (`senders-ops` → senders-aviz, `senders-dev` → senders-aviz-dev) | Missing → `/api/*` returns 503 `not_configured` |
| `PUSH_WEBHOOK_SECRET` | `x-push-secret` for internal sends | `openssl rand -hex 32` | Worker secret | Missing (optional) |
| `APNS_KEY_ID` = `MWRK5JWLRC`, `APNS_TEAM_ID` = `6JUBUYK73K`, `APNS_KEY_P8` | Direct APNs from the Worker | Apple Developer → Keys. **The `.p8` is held by DA** | Worker secrets | Missing (`.p8`). APNs itself is configured in both Firebase projects |
| `FIREBASE_PROJECT_ID` | `senders-aviz` (prod), `senders-aviz-dev` (`env.dev`) | — | `wrangler.jsonc` vars | **Set** |
| `OWNER_EMAILS` | Always-superadmin emails | — | `wrangler.jsonc` vars | Set |
| `AUTO_APPROVE_EMAILS` | Verified emails approved at sign-up (not admin) | — | `wrangler.jsonc` vars | Set |
| `MEDIA` → `senders-media-prod` / `senders-media-dev` | R2 bucket bindings | Cloudflare R2 | `wrangler.jsonc` | **Buckets not created** (`wrangler r2 bucket create …`) |
| `MEDIA_PUBLIC_BASE`, `ALLOWED_ORIGINS`, `APNS_SANDBOX` | Optional Worker vars | — | `wrangler.jsonc` / dashboard | Optional |
| `VITE_FIREBASE_*`, `VITE_GOOGLE_WEB_CLIENT_ID`, `VITE_GOOGLE_IOS_CLIENT_ID` | Public web config + OAuth client ids | Firebase web app / Auth → Google, per project | `config/<env>.env` (committed) | **Set** for prod and dev |
| `VITE_SUPPORT_EMAIL` | Support email | Ilay | `config/*.env` | Missing |
| Migration-only: `SUPABASE_DB_URL` (or `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`), `FIREBASE_SERVICE_ACCOUNT_FILE`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | One-time migration | Supabase / Firebase / Cloudflare R2 API token | Local shell of whoever runs `migration/migrate.mjs`; never CI | Missing (delete the R2 token afterwards) |
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_ADMIN_EMAIL` | Used **only by the old `deploy.yml` on `main`** (Supabase site); unused on `dev` / `native-app` | — | GitHub secrets | Exist; see "Delete after migration" |

### Delete after migration

Remove these only **after** `dev` has been merged to `main` and the Firebase prod deploy is green:

- GitHub secret `VITE_SUPABASE_URL`
- GitHub secret `VITE_SUPABASE_ANON_KEY`
- GitHub secret `VITE_ADMIN_EMAIL` (the value lives in `config/*.env` now)
- The Supabase project itself, once the migration has been verified (`migration/README.md`) and a backup is kept.

Why the order matters: `main`'s current `deploy.yml` (the Supabase site) still writes these three secrets into
`.env.local` and **fails if one is missing**. The `deploy.yml` on this branch uses none of them: it builds
`npm run build:prod` from `config/prod.env` (the Firebase app). So the first push to `main` after the merge
builds and deploys the Firebase app to `senders-ops`, and from then on the secrets are dead. The
`deploy.yml` triggers are unchanged (every push to `main` + manual dispatch).

## Blockers (in order)

1. **R2 buckets** `senders-media-prod` and `senders-media-dev` do not exist. The Worker deploy fails
   on the missing binding until they are created.
2. **Worker secrets** `FIREBASE_SERVICE_ACCOUNT_JSON` (each Worker, matching its project: senders-aviz /
   senders-aviz-dev), and the APNs `.p8` (held by DA) for iOS push.
3. **iOS signing**: `IOS_DIST_CERT_P12_BASE64` + `IOS_DIST_CERT_PASSWORD` and the two App Store profiles
   ("iOS signing in CI"). Until then `ios-release.yml` skips the macOS job (warning, not red).
4. **Google sign-in on Play-installed builds**: the Play app-signing SHA-1 is not on the Android OAuth clients
   (senders-aviz for `co.aviz.senders`, senders-aviz-dev for `co.aviz.senders.dev`).
5. **Firebase Auth** in both projects: authorized domains (see "Sign-in"), the Apple Services ID + key for the
   web, and the password-reset action URL. Providers are enabled.
6. **Rules + indexes**: set `DEPLOY_FIRESTORE_RULES_PROD` / `_DEV` = `true` (the service-account secrets exist),
   or `npm run deploy-rules -- --project prod|dev` locally.
7. **Push files**: `GOOGLE_SERVICES_JSON_*` / `GOOGLE_SERVICE_INFO_PLIST_*` from each project.
8. **Migration**: `migration/README.md` (dry run, migrate, `auth:import`, verification) during a short write freeze.
9. Support email, terms review, 1024 px icon master. (A custom domain is optional, see "Domains".)

**Note:** the account-deletion endpoint can't be checked end to end until blockers 1, 2 and 5 are done.

## Prod promotion checklist (dev → main)

**Can `main` be merged without deploying the Worker? No, not from the repo side.** `deploy.yml` runs on every
push to `main` (no `paths` filter, no marker, no `if:` on the `deploy` job): it runs `npm run build:prod`, the
bundle check, and `wrangler deploy` of **`senders-ops`** (site + `/api/*` + `/media/*`). The merge is the cutover:
the live Supabase site is replaced by the Firebase app. The same push also starts `android-release.yml` and
`ios-release.yml` (prod apps). The only brakes are outside the repo: protection rules (required reviewers) on the
GitHub Environment `production`, which the `deploy` job uses, or disabling the workflow in the Actions UI before
the merge. If the R2 bucket is missing, the deploy step fails (not a plan, just a red run). The rules job only runs
with `DEPLOY_FIRESTORE_RULES_PROD=true`.

Do the steps in this order; everything before step 6 leaves the live site untouched.

1. **R2 bucket**: `npx wrangler r2 bucket create senders-media-prod` (binding `MEDIA`; without it the deploy fails).
2. **Worker secrets** on `senders-ops` (`npx wrangler secret put <NAME>`): `FIREBASE_SERVICE_ACCOUNT_JSON` (a
   senders-aviz service account; another project → `503 project_mismatch`), optional `PUSH_WEBHOOK_SECRET`,
   `APNS_KEY_ID` / `APNS_TEAM_ID` / `APNS_KEY_P8`. Secrets survive deploys. Vars (`FIREBASE_PROJECT_ID`,
   `OWNER_EMAILS`, `AUTO_APPROVE_EMAILS`) come from `wrangler.jsonc` with the deploy.
3. **Rules + indexes** on senders-aviz: a commit with `[rules]` in the head message and `DEPLOY_FIRESTORE_RULES_PROD=true`,
   or `npm run deploy-rules -- --project prod`. Check that the indexes are built (Firebase console).
4. **Firebase Auth (senders-aviz)**: authorized domain `senders-ops.ilay-zloof.workers.dev`, password-reset action URL
   `https://senders-ops.ilay-zloof.workers.dev/login.html`, Apple Services ID for the web if `VITE_APPLE_WEB_ENABLED` is turned on.
5. **Migration** (`migration/README.md`), during a short write freeze on Supabase: dry run → migrate with
   `--media-base https://senders-ops.ilay-zloof.workers.dev/media` → `auth:import` → delete `migration/out/users.json`. The script writes Firestore and R2
   directly (service account + R2 S3 token); it does not need the new Worker. Then run the approval of existing
   owners if needed ("Owners and admins").
6. **Merge `dev` → `main`** (PR). `deploy.yml` deploys `senders-ops` with the Firebase build; this is the cutover.
7. **Check**: `https://senders-ops.ilay-zloof.workers.dev/api/health` reports `project: senders-aviz` and media on; sign in, upload a reel, delete a test
   account; the `migration/README.md` verification checklist.
8. **APP_ORIGIN**: `config/prod.env` `VITE_APP_ORIGIN` = `https://senders-ops.ilay-zloof.workers.dev` (committed). Leave the repo variable
   `APP_ORIGIN_PROD` unset unless a custom domain comes later ("Domains").
9. **Store submissions**: the push to `main` builds the prod apps (Play internal track, TestFlight). Then in App Store
   Connect / Play Console: privacy, terms, support and account-deletion URLs ("Legal and support pages"), data safety /
   privacy labels, review notes with a demo account (approved), screenshots, then submit for review / promote
   from internal.
10. **After a green prod deploy**: remove the secrets in "Delete after migration"; keep Supabase read-only for 30 days.

## Backlog

- **Apple ITMS-90725**: from April 2027 App Store Connect only accepts builds made with the **iOS 27 SDK (Xcode 27)**.
  When GitHub publishes a macOS image with Xcode 27, update `ios-release.yml`: the `runs-on` image (today
  `macos-26`) and the "Select Xcode" step (today `/Applications/Xcode_26.6.app`), then the "Xcode pin" note in "CI"
  and "Local builds". Check the Capacitor / plugin support for iOS 27 at the same time.

## Language

`js/i18n.js` `readLang()`: the saved choice (`localStorage['senders-lang']`, set in Settings or the ☰ menu) >
device language (app: `@capacitor/device` `Device.getLanguageCode()`, cached in `senders-device-lang`; web:
`navigator.languages`) > English. `he` / `iw` / `he-*` = Hebrew, anything else = English. Every page sets
`<html lang dir>` before first paint the same way. Legal pages exist as `/<page>.html` (Hebrew) and
`/en/<page>.html`; in-app links follow the language (`legalHref()`). All UI text goes through `t()` /
`data-i18n*` (`js/i18n.js`, `js/i18n-data.js`, `js/i18n-pages.js`); `tests/i18n.test.js` checks every key exists in both.
