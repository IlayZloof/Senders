#!/bin/bash
# Offline test for 024_delete_account.sql. Never run against the live project.
# Usage: PGPORT=55433 ./run_tests.sh   (needs a local Postgres 17 superuser "postgres", socket in /tmp)
set -u
cd "$(dirname "$0")"
PORT=${PGPORT:-55433}
ADM="psql -h /tmp -p $PORT -U postgres -v ON_ERROR_STOP=1 -q -At"
$ADM -d postgres -c "drop database if exists t024" -c "create database t024" >/dev/null
P="$ADM -d t024"
S=../020_enforce_user_approval
$P -f $S/00_stub.sql -f $S/01_live.sql -f $S/02_live_funcs.sql >/dev/null
$P -f ../../migrations/020_enforce_user_approval.sql >/dev/null 2>&1 || { echo "020 failed"; exit 1; }
$P -f ../022_admin_delete_user/03_extra.sql >/dev/null
# apply twice: must be idempotent
$P -f ../../migrations/024_delete_account.sql >/dev/null && $P -f ../../migrations/024_delete_account.sql >/dev/null || { echo "024 failed"; exit 1; }

A=00000000-0000-0000-0000-00000000000a   # ilay (admin, from 01_live seed)
E=00000000-0000-0000-0000-00000000000e   # old@x.com (active user)
T=00000000-0000-0000-0000-0000000000f1   # target (deletes own account)
pass=0; fail=0
as() { echo "set role $2; select set_config('request.jwt.claims', '{\"sub\":\"$1\",\"role\":\"$2\"}', false);"; }
t() { out=$($P -c "$3" 2>&1); rc=$?
  if { [ "$2" = ok ] && [ $rc -eq 0 ]; } || { [ "$2" = fail ] && [ $rc -ne 0 ]; }; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1 (rc=$rc) $out"; fail=$((fail+1)); fi; }
q() { $P -c "$1" | tail -1; }
eq() { v=$(q "$2"); if [ "$v" = "$3" ]; then echo "PASS  $1 = $v"; pass=$((pass+1)); else echo "FAIL  $1 = $v (expected $3)"; fail=$((fail+1)); fi; }

$P <<SQL >/dev/null
update profiles set status='active' where id in ('$E');
insert into auth.users(id,email) values ('$T','target@x.com');
update profiles set status='active' where id='$T';
insert into spots(id,name,status,created_by) values ('sp-t','target spot','approved','$T'), ('sp-e','other spot','approved','$E');
insert into jump_videos(id,user_id,spot_id,video_url) values ('v-t','$T','sp-t','u1'), ('v-e','$E','sp-e','u2');
insert into jump_video_comments(id,video_id,user_id,text) values ('c1','v-t','$E','on target reel'), ('c2','v-e','$T','target on other reel'), ('c3','v-e','$E','keep');
insert into jump_video_likes(video_id,user_id) values ('v-t','$E'), ('v-e','$T'), ('v-e','$E');
insert into jump_video_saves(user_id,video_id) values ('$E','v-t'), ('$T','v-e'), ('$E','v-e');
insert into experiences(id,spot_id,user_id,text) values ('x1','sp-e','$T','x');
insert into jumps(id,spot_id,user_id,height) values ('j1','sp-e','$T',5);
insert into admin_notifications(id,type,title,user_id) values ('n1','new_spot','t','$T');
insert into invitations(email,invited_by) values ('friend@x.com','$T');
insert into audit_log(admin_user_id,action,target_user_id,details) values ('$A','USER_REACTIVATED','$T','x');
insert into storage.objects(bucket_id,name,owner) values ('jump-videos','$T/a.mp4','$T');
insert into mystery_refs(who) values ('$T'); insert into mystery_soft(who) values ('$T');
SQL

eq "function owner + security definer" "select pg_get_userbyid(proowner)||','||prosecdef from pg_proc where proname='delete_account_data'" "postgres,true"
eq "anon cannot execute" "select has_function_privilege('anon','public.delete_account_data(uuid)','execute')" "f"
eq "authenticated cannot execute" "select has_function_privilege('authenticated','public.delete_account_data(uuid)','execute')" "f"
eq "service_role can execute" "select has_function_privilege('service_role','public.delete_account_data(uuid)','execute')" "t"
t "a signed-in user cannot call it (even for self)" fail "$(as $T authenticated) select delete_account_data('$T');"
t "null target refused" fail "$(as $T service_role) select delete_account_data(null);"
t "unknown user refused" fail "$(as $T service_role) select delete_account_data(gen_random_uuid());"

t "service_role deletes the account" ok "$(as $T service_role) select delete_account_data('$T');"
eq "auth.users row gone" "select count(*) from auth.users where id='$T'" "0"
eq "profile gone" "select count(*) from profiles where id='$T'" "0"
eq "own reel gone, other kept" "select string_agg(id,',') from jump_videos" "v-e"
eq "comments left (only c3)" "select string_agg(id,',') from jump_video_comments" "c3"
eq "likes left" "select count(*) from jump_video_likes" "1"
eq "saves left" "select count(*) from jump_video_saves" "1"
eq "experiences/jumps removed" "select (select count(*) from experiences)+(select count(*) from jumps)" "0"
eq "spot kept, unlinked" "select coalesce(created_by::text,'null') from spots where id='sp-t'" "null"
eq "notification kept, unlinked" "select coalesce(user_id::text,'null') from admin_notifications where id='n1'" "null"
eq "invitation kept, unlinked" "select coalesce(invited_by::text,'null') from invitations where email='friend@x.com'" "null"
eq "audit row unlinked" "select coalesce(target_user_id::text,'null') from audit_log where action='USER_REACTIVATED'" "null"
eq "storage row owner unlinked (files are removed by the Worker)" "select coalesce(max(owner::text),'null') from storage.objects where name like '$T/%'" "null"
eq "safety net: NOT NULL FK row deleted" "select count(*) from mystery_refs" "0"
eq "safety net: nullable FK nulled" "select count(*)||','||count(who) from mystery_soft" "1,0"
t "deleting again -> not found" fail "$(as $T service_role) select delete_account_data('$T');"
t "the last active admin cannot delete themselves" fail "$(as $A service_role) select delete_account_data('$A');"
eq "admin still there" "select count(*) from profiles where id='$A'" "1"

echo "TOTAL pass=$pass fail=$fail"
[ $fail -eq 0 ]
