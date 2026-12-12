# Supabase → Firebase + R2 migration (one-time)

`migrate.mjs` copies the Supabase project (prod `rtaqgkaobhecupjzxdex`) into Firebase
(`senders-aviz`) and Cloudflare R2 (`senders-media-prod`):

| From (Supabase) | To |
|---|---|
| 13 `public.*` tables + `reports`, `user_blocks`, `push_tokens` | Firestore collections with the same snake_case fields (data model: `docs/native-apps.md`) |
| `profiles.email` | `accounts/{uid}.email` (owner and admins only) |
| `profiles.is_admin` | `profiles/{uid}/private/authority { role }` (server-only) plus the `is_admin` mirror |
| `auth.users` (bcrypt) + `auth.identities` (Google, Apple) | `out/users.json` for `firebase auth:import --hash-algo=BCRYPT` |
| Storage bucket `jump-videos` | R2 `videos/<uid>/<file>`, and `jump_videos.video_url` is rewritten to `<media-base>/videos/...` |
| `data:image/...` avatars in `profiles.avatar_url` | R2 `avatars/<uid>/migrated-<hash>.<ext>`, URL rewritten |

**Firebase uid = Supabase UUID.** `user_id`, `created_by` and similar references therefore stay valid
without a remap.

`migration/supabase/` is the old schema, RLS and RPC SQL. It is kept as a read-only reference for
the rules port (`firestore.rules`). Nothing uses it any more.

**Note:** the script has never been run against a live project. Do the first run with `--dry-run`.

## Credentials (local shell only, never committed)

| Variable | What | Where to get it |
|---|---|---|
| `SUPABASE_DB_URL` | Postgres connection string. This is the only way to read the bcrypt hashes and `auth.identities`. Install the driver with `npm i --no-save pg`. | Supabase → Project Settings → Database → Connection string (session pooler) |
| or `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | PostgREST and Storage. Auth then comes from `--auth-json`. | Supabase → Project Settings → API |
| `FIREBASE_SERVICE_ACCOUNT_FILE` | Path to the service-account JSON for the target project. Its `project_id` must equal `--project`. | Firebase console → Project settings → Service accounts |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | An R2 S3 API token with write access to that one bucket. Use it for the migration only, then delete it. | Cloudflare → R2 → Manage API tokens |
| `OWNER_EMAILS` (optional) | Emails that become `superadmin`. Default: the same as the Worker. | `wrangler.jsonc` |

The Worker itself never needs R2 keys, because it uses the `MEDIA` binding.

### Auth export without a Postgres URL

In the Supabase SQL editor:

```sql
select u.id, u.email, u.encrypted_password, u.email_confirmed_at, u.confirmed_at, u.created_at,
       u.last_sign_in_at, u.banned_until, u.raw_user_meta_data,
       coalesce(json_agg(json_build_object('provider', i.provider, 'provider_id', i.provider_id,
                'identity_data', i.identity_data)) filter (where i.id is not null), '[]') as identities
from auth.users u left join auth.identities i on i.user_id = u.id group by u.id;
```

Download the result as JSON to a private path outside the repo, then pass it with `--auth-json <file>`.
The file contains password hashes, so delete it after the import.

## Order of steps

1. **Prerequisites** (see "Blockers" in `docs/native-apps.md`):
   - The Firebase project exists, with Email/Password, Google and Apple sign-in enabled.
   - `npm run deploy-rules` has been run for that project.
   - The R2 bucket exists and the Worker has been deployed with `MEDIA` bound and `FIREBASE_*` secrets set.
2. **Freeze writes on Supabase.** Announce a short maintenance window. Set the old app to read-only,
   or stop accepting uploads.
3. **Dry run:**
   ```sh
   node migration/migrate.mjs --project senders-aviz --media-base https://<site>/media --dry-run
   ```
   Check the counts. Every `<table>.read` should equal `<table>.written`. Any `*.failed`,
   `videos.bad_path` or `spot_posts.photo_over_700k` needs a look before going further.
4. **Migrate:**
   ```sh
   node migration/migrate.mjs --project senders-aviz --media-base https://<site>/media
   ```
   This writes Firestore and R2, plus `migration/out/users.json` (mode 0600, git-ignored) and
   `migration/out/report.json`. It is idempotent, so you can re-run it after a failure. Use
   `--only <tables>` to redo only part of the data, and `--skip-media` to skip copying R2 files.
5. **Import the auth users.** Supabase uses bcrypt cost 10:
   ```sh
   npx firebase-tools auth:import migration/out/users.json --hash-algo=BCRYPT --rounds=10 --project senders-aviz
   ```
   Then delete `migration/out/users.json`.
6. **Auth provider settings:**
   - Add the site domain to Firebase Auth → Authorized domains.
   - Set the password-reset email action URL to `https://<site>/login.html`.
     login.html handles `mode=resetPassword&oobCode=...`.
7. **Cutover.** Release the Firebase build:
   - web: `deploy.yml`
   - apps: `android-release` / `ios-release`, bumping the build numbers
8. **Verify** (checklist below), then keep Supabase read-only for at least 30 days before pausing it.

## Verification checklist

- [ ] `report.json` counts match the Supabase row counts, per table:
      `select count(*) from public.<table>`.
- [ ] Firebase Auth user count = `select count(*) from auth.users`. Spot-check a few uids: they
      should be the same UUIDs.
- [ ] Email and password sign-in works with an **existing** password, which confirms the bcrypt import.
- [ ] Google sign-in on an existing Google account lands on the **same** profile, not a new pending one.
- [ ] Apple sign-in in the iOS app reaches the same account. Apple accounts migrate by email or uid;
      if one does not, see the note below.
- [ ] An approved user sees the map, spots, reels, comments, likes and saves. A pending user only
      sees `waiting.html`.
- [ ] Admin: the users list with emails, approve and disable, role change, spot approve/reject,
      reports, audit log.
- [ ] Reels play from `/media/videos/...` with Range requests (seeking works on iOS Safari).
      Uploading a new reel and deleting one also work.
- [ ] Avatars load from `/media/avatars/...`.
- [ ] Push: reinstalling the app registers a new `push_tokens` doc, and approving a spot sends the push.
- [ ] Account deletion removes the Auth user, the Firestore docs and the R2 files.
- [ ] No request goes to `*.supabase.co` (browser network tab and the app's Safari or Chrome inspector).

**Apple note:** Supabase stored the Apple `sub` in `auth.identities`, and the import carries it over
as `providerUserInfo apple.com`. If Firebase rejects that, the user signs in with Apple, Firebase
links by email, and an admin may need to merge the accounts. In that case, record the uids in
`report.json`.

## Rollback

All the old data is left untouched. The script only reads from Supabase.

1. Before step 8, revert the client:
   - web: redeploy the last Supabase commit, i.e. the `main` tag before this PR
   - apps: keep the previous store build live, or roll back the staged release
2. Writes made on Firebase after the cutover do not flow back. Supabase stays read-only, so
   communicate a cutoff time.
3. To clean up a failed attempt:
   - Delete the Firestore collections: `npx firebase-tools firestore:delete --all-collections --project <id>`.
     **Destructive:** double-check the project id first.
   - Delete the imported auth users in the console.
   - Empty the R2 bucket prefix `videos/` / `avatars/`.
   - Then run the migration again.
