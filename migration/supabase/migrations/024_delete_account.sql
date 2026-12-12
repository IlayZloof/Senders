-- 024: In-app account deletion (App Store guideline 5.1.1(v), Google Play account deletion).
--
-- The app calls the Worker: POST /api/account/delete with the user's Supabase access token
-- (worker.js). The Worker verifies the token, deletes the user's files in the jump-videos bucket
-- through the Storage API (SQL cannot delete storage objects), then calls this function with the
-- service_role key. docs/native-apps.md "Account deletion".
--
-- delete_account_data(target_id) does, in one transaction (same rules as admin_delete_user, 022):
--   Removes the user's own activity: their reels (jump_videos) with all comments/likes/saves on
--     them; their comments, likes and saves on other reels; experiences, jumps, spot_posts,
--     meetups; reports they filed, blocks, push tokens (025/026 tables, via the FK safety net).
--   Keeps shared data, unlinked: spots they added (created_by -> null), admin notifications
--     (user_id -> null), invitations they sent (invited_by -> null).
--   Any other public table with a single-column FK to the user: nullable -> null, NOT NULL -> row deleted.
--   Audit rows that point at the user lose the link; rows the user wrote as admin are removed.
--   Deletes the profiles row and the auth.users row (identities / sessions / refresh tokens cascade).
--   Refuses to delete the last active admin.
--
-- Only service_role may execute it (never anon / authenticated): the caller is the Worker, which
-- has already checked that the token belongs to target_id.
-- Idempotent (create or replace). Run in the Supabase SQL Editor as postgres.
-- Rollback: 024_delete_account_rollback.sql

begin;

create or replace function public.delete_account_data(target_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  target public.profiles%rowtype;
  has_profile boolean := false;
  has_auth boolean := false;
  remaining_admins int;
  vids text[] := '{}';
  fk record;
begin
  if target_id is null then
    raise exception 'target_id is required';
  end if;

  select * into target from public.profiles where id = target_id for update;
  has_profile := found;
  select exists (select 1 from auth.users where id = target_id) into has_auth;
  if not has_profile and not has_auth then
    raise exception 'user not found' using errcode = 'P0002';
  end if;

  if has_profile and coalesce(target.is_admin, false) and target.status = 'active' then
    select count(*) into remaining_admins
    from public.profiles
    where is_admin = true and status = 'active' and id <> target_id;
    if remaining_admins = 0 then
      raise exception 'cannot delete the last active admin' using errcode = '42501';
    end if;
  end if;

  -- Reels and social rows
  if to_regclass('public.jump_videos') is not null then
    select coalesce(array_agg(id::text), '{}') into vids
    from public.jump_videos where user_id = target_id;
  end if;
  if to_regclass('public.jump_video_comments') is not null then
    delete from public.jump_video_comments where user_id = target_id or video_id::text = any (vids);
  end if;
  if to_regclass('public.jump_video_likes') is not null then
    delete from public.jump_video_likes where user_id = target_id or video_id::text = any (vids);
  end if;
  if to_regclass('public.jump_video_saves') is not null then
    delete from public.jump_video_saves where user_id = target_id or video_id::text = any (vids);
  end if;
  if to_regclass('public.jump_videos') is not null then
    delete from public.jump_videos where user_id = target_id;
  end if;

  -- Personal content
  if to_regclass('public.experiences') is not null then
    delete from public.experiences where user_id = target_id;
  end if;
  if to_regclass('public.jumps') is not null then
    delete from public.jumps where user_id = target_id;
  end if;
  if to_regclass('public.spot_posts') is not null then
    execute 'delete from public.spot_posts where user_id = $1' using target_id;
  end if;
  if to_regclass('public.meetups') is not null then
    execute 'delete from public.meetups where user_id = $1' using target_id;
  end if;

  -- Shared data stays, unlinked
  if to_regclass('public.spots') is not null then
    update public.spots set created_by = null where created_by = target_id;
  end if;
  if to_regclass('public.admin_notifications') is not null then
    update public.admin_notifications set user_id = null where user_id = target_id;
  end if;
  if to_regclass('public.invitations') is not null then
    update public.invitations set invited_by = null where invited_by = target_id;
  end if;

  -- Safety net: any other single-column FK in public -> profiles/auth.users
  for fk in
    select c.conrelid::regclass as tbl, a.attname as col, a.attnotnull as notnull
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    join pg_namespace n on n.oid = (select relnamespace from pg_class where oid = c.conrelid)
    where c.contype = 'f'
      and array_length(c.conkey, 1) = 1
      and n.nspname = 'public'
      and c.confrelid in ('public.profiles'::regclass, 'auth.users'::regclass)
      and c.conrelid <> 'public.profiles'::regclass
      and c.conrelid <> coalesce(to_regclass('public.audit_log')::oid, 0::oid)
  loop
    if fk.notnull then
      execute format('delete from %s where %I = $1', fk.tbl, fk.col) using target_id;
    else
      execute format('update %s set %I = null where %I = $1', fk.tbl, fk.col, fk.col) using target_id;
    end if;
  end loop;

  -- Audit log
  if to_regclass('public.audit_log') is not null then
    update public.audit_log set target_user_id = null where target_user_id = target_id;
    delete from public.audit_log where admin_user_id = target_id;
  end if;

  -- Account
  if has_profile then
    delete from public.profiles where id = target_id;
  end if;
  if has_auth then
    if exists (
      select 1 from pg_constraint
      where contype = 'f'
        and conrelid = coalesce(to_regclass('storage.objects')::oid, 0::oid)
        and confrelid = 'auth.users'::regclass
    ) then
      begin
        execute 'update storage.objects set owner = null where owner = $1' using target_id;
      exception when others then
        raise notice 'delete_account_data: could not unlink storage objects: %', sqlerrm;
      end;
    end if;
    delete from auth.users where id = target_id;
  end if;
end;
$fn$;

alter function public.delete_account_data(uuid) owner to postgres;
revoke all on function public.delete_account_data(uuid) from public, anon, authenticated;
grant execute on function public.delete_account_data(uuid) to service_role;

commit;

notify pgrst, 'reload schema';

-- Verify (one row, owner postgres, security definer = true, authenticated cannot execute):
--   select p.proname, pg_get_userbyid(p.proowner), p.prosecdef,
--          has_function_privilege('authenticated', p.oid, 'execute') as authenticated_exec
--   from pg_proc p where p.proname = 'delete_account_data';
