-- Rollback for 025_reports_blocks.sql. Drops reports + user_blocks (their rows are lost) and the
-- policies 025 added. Comments / spot posts go back to "no delete policy".
begin;
do $$
declare
  tbl text;
begin
  foreach tbl in array array['jump_videos', 'jump_video_comments', 'spot_posts'] loop
    if to_regclass('public.' || tbl) is not null then
      execute format('drop policy if exists "Hide blocked users" on public.%I', tbl);
    end if;
  end loop;
  if to_regclass('public.jump_video_comments') is not null then
    drop policy if exists "Owners or admins delete comments" on public.jump_video_comments;
  end if;
  if to_regclass('public.spot_posts') is not null then
    drop policy if exists "Owners or admins delete spot posts" on public.spot_posts;
  end if;
end $$;
drop function if exists public.is_blocked_by_me(uuid);
drop table if exists public.user_blocks;
drop table if exists public.reports;
commit;
notify pgrst, 'reload schema';
