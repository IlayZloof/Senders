-- 025: Report & block + moderation queue (App Store guideline 1.2 user-generated content,
-- Google Play UGC policy). docs/native-apps.md "Moderation".
--
-- reports      anyone signed in can report a spot / video / comment / user / post; reporters see
--              their own reports; active admins (is_active_admin()) see and update all of them.
-- user_blocks  a user hides another user's content for themselves; owner-only rows.
-- Blocked users' reels, comments and spot posts are hidden from the blocker by restrictive SELECT
-- policies (admins are exempt so moderation still sees everything); the client filters too.
-- Owners and admins may delete comments and spot posts (moderation "remove content").
--
-- Idempotent. Run in the Supabase SQL Editor as postgres. Rollback: 025_reports_blocks_rollback.sql

begin;

-- ── reports ────────────────────────────────────────────────────────────────
create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  target_type text not null check (target_type in ('spot', 'video', 'comment', 'user', 'post')),
  target_id text not null check (char_length(target_id) between 1 and 200),
  -- Owner of the reported content (when known), so admins can act on the person.
  target_user_id uuid references public.profiles(id) on delete set null,
  reason text not null check (reason in ('spam', 'harassment', 'hate', 'sexual', 'violence', 'dangerous', 'false_info', 'other')),
  details text check (details is null or char_length(details) <= 1000),
  -- Context for the moderator: e.g. {"video_id": "..."} for a comment, and a short excerpt.
  context jsonb not null default '{}'::jsonb check (pg_column_size(context) <= 4000),
  status text not null default 'open' check (status in ('open', 'actioned', 'dismissed')),
  created_at timestamptz not null default now(),
  reviewed_by uuid references public.profiles(id) on delete set null,
  reviewed_at timestamptz,
  action text check (action is null or char_length(action) <= 200)
);

create index if not exists reports_status_created_idx on public.reports (status, created_at desc);
create index if not exists reports_target_idx on public.reports (target_type, target_id);
-- One open report per person per target (re-reporting the same thing is a no-op).
create unique index if not exists reports_one_open_per_reporter
  on public.reports (reporter_id, target_type, target_id) where status = 'open';

alter table public.reports enable row level security;

drop policy if exists "Reporters file reports" on public.reports;
create policy "Reporters file reports" on public.reports
  for insert to authenticated
  with check (
    reporter_id = auth.uid()
    and status = 'open'
    and reviewed_by is null
    and reviewed_at is null
    and action is null
  );

drop policy if exists "Reporters see own reports, admins see all" on public.reports;
create policy "Reporters see own reports, admins see all" on public.reports
  for select to authenticated
  using (reporter_id = auth.uid() or public.is_active_admin());

drop policy if exists "Admins review reports" on public.reports;
create policy "Admins review reports" on public.reports
  for update to authenticated
  using (public.is_active_admin())
  with check (public.is_active_admin());

drop policy if exists "Admins delete reports" on public.reports;
create policy "Admins delete reports" on public.reports
  for delete to authenticated
  using (public.is_active_admin());

revoke all on public.reports from anon;
grant select, insert, update, delete on public.reports to authenticated;

-- ── user_blocks ────────────────────────────────────────────────────────────
create table if not exists public.user_blocks (
  blocker_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  blocked_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);

create index if not exists user_blocks_blocked_idx on public.user_blocks (blocked_id);

alter table public.user_blocks enable row level security;

drop policy if exists "Blocks are private to the blocker" on public.user_blocks;
create policy "Blocks are private to the blocker" on public.user_blocks
  for select to authenticated using (blocker_id = auth.uid());

drop policy if exists "Users block others" on public.user_blocks;
create policy "Users block others" on public.user_blocks
  for insert to authenticated with check (blocker_id = auth.uid());

drop policy if exists "Users unblock" on public.user_blocks;
create policy "Users unblock" on public.user_blocks
  for delete to authenticated using (blocker_id = auth.uid());

revoke all on public.user_blocks from anon;
grant select, insert, delete on public.user_blocks to authenticated;

-- ── Hide blocked users' content from the blocker ───────────────────────────
create or replace function public.is_blocked_by_me(other uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select auth.uid() is not null
     and other is not null
     and exists (select 1 from public.user_blocks where blocker_id = auth.uid() and blocked_id = other);
$fn$;
alter function public.is_blocked_by_me(uuid) owner to postgres;
revoke all on function public.is_blocked_by_me(uuid) from public;
grant execute on function public.is_blocked_by_me(uuid) to anon, authenticated, service_role;

do $$
declare
  tbl text;
begin
  foreach tbl in array array['jump_videos', 'jump_video_comments', 'spot_posts'] loop
    if to_regclass('public.' || tbl) is not null then
      execute format('drop policy if exists "Hide blocked users" on public.%I', tbl);
      execute format(
        'create policy "Hide blocked users" on public.%I as restrictive for select '
        'using (public.is_active_admin() or not public.is_blocked_by_me(user_id))', tbl);
    end if;
  end loop;
end $$;

-- ── Owners and admins delete comments / spot posts (moderation) ────────────
do $$
begin
  if to_regclass('public.jump_video_comments') is not null then
    drop policy if exists "Owners or admins delete comments" on public.jump_video_comments;
    create policy "Owners or admins delete comments" on public.jump_video_comments
      for delete to authenticated using (auth.uid() = user_id or public.is_active_admin());
    grant delete on public.jump_video_comments to authenticated;
  end if;
  if to_regclass('public.spot_posts') is not null then
    drop policy if exists "Owners or admins delete spot posts" on public.spot_posts;
    create policy "Owners or admins delete spot posts" on public.spot_posts
      for delete to authenticated using (auth.uid() = user_id or public.is_active_admin());
    grant delete on public.spot_posts to authenticated;
  end if;
end $$;

commit;

notify pgrst, 'reload schema';
