-- 026: Push notification device tokens (docs/native-apps.md "Push").
--
-- One row per device: an FCM registration token (Android directly; iOS: the APNs token converted to
-- an FCM token by the Worker, POST /api/push/register). The Worker (service_role) writes rows on
-- registration and reads them to send through FCM HTTP v1; it deletes tokens FCM reports as
-- UNREGISTERED. Users can see and remove only their own tokens (sign-out removes this device's row).
-- Rows go away with the account (ON DELETE CASCADE; 024 delete_account_data).
--
-- Idempotent. Run in the Supabase SQL Editor as postgres. Rollback: 026_push_tokens_rollback.sql

begin;

create table if not exists public.push_tokens (
  token text primary key check (char_length(token) between 20 and 4096),
  user_id uuid not null references public.profiles(id) on delete cascade,
  platform text not null check (platform in ('ios', 'android', 'web')),
  app_id text check (app_id is null or char_length(app_id) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists push_tokens_user_idx on public.push_tokens (user_id);

alter table public.push_tokens enable row level security;

drop policy if exists "Owners read own push tokens" on public.push_tokens;
create policy "Owners read own push tokens" on public.push_tokens
  for select to authenticated using (user_id = auth.uid());

drop policy if exists "Owners add own push tokens" on public.push_tokens;
create policy "Owners add own push tokens" on public.push_tokens
  for insert to authenticated with check (user_id = auth.uid());

drop policy if exists "Owners update own push tokens" on public.push_tokens;
create policy "Owners update own push tokens" on public.push_tokens
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "Owners delete own push tokens" on public.push_tokens;
create policy "Owners delete own push tokens" on public.push_tokens
  for delete to authenticated using (user_id = auth.uid());

revoke all on public.push_tokens from anon;
grant select, insert, update, delete on public.push_tokens to authenticated;

commit;

notify pgrst, 'reload schema';
