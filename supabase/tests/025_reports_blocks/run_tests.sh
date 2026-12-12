#!/bin/bash
# Offline test for 025_reports_blocks.sql. Never run against the live project.
# Usage: PGPORT=55433 ./run_tests.sh   (needs a local Postgres 17 superuser "postgres", socket in /tmp)
set -u
cd "$(dirname "$0")"
PORT=${PGPORT:-55433}
ADM="psql -h /tmp -p $PORT -U postgres -v ON_ERROR_STOP=1 -q -At"
$ADM -d postgres -c "drop database if exists t025" -c "create database t025" >/dev/null
P="$ADM -d t025"
S=../020_enforce_user_approval
$P -f $S/00_stub.sql -f $S/01_live.sql -f $S/02_live_funcs.sql >/dev/null
$P -f ../../migrations/020_enforce_user_approval.sql >/dev/null 2>&1 || { echo "020 failed"; exit 1; }
$P -c "create extension if not exists pgcrypto;" >/dev/null
# apply twice: must be idempotent
$P -f ../../migrations/025_reports_blocks.sql >/dev/null && $P -f ../../migrations/025_reports_blocks.sql >/dev/null || { echo "025 failed"; exit 1; }
$P -f ../../migrations/024_delete_account.sql >/dev/null || { echo "024 failed"; exit 1; }

A=00000000-0000-0000-0000-00000000000a   # ilay (active admin)
E=00000000-0000-0000-0000-00000000000e   # old@x.com
U=00000000-0000-0000-0000-0000000000c1   # reporter / blocker
pass=0; fail=0
as() { echo "set role authenticated; select set_config('request.jwt.claims', '{\"sub\":\"$1\",\"role\":\"authenticated\"}', false);"; }
t() { out=$($P -c "$3" 2>&1); rc=$?
  if { [ "$2" = ok ] && [ $rc -eq 0 ]; } || { [ "$2" = fail ] && [ $rc -ne 0 ]; }; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1 (rc=$rc) $out"; fail=$((fail+1)); fi; }
q() { $P -c "$1" | tail -1; }
eq() { v=$(q "$2"); if [ "$v" = "$3" ]; then echo "PASS  $1 = $v"; pass=$((pass+1)); else echo "FAIL  $1 = $v (expected $3)"; fail=$((fail+1)); fi; }

$P <<SQL >/dev/null
insert into auth.users(id,email) values ('$U','u@x.com');
update profiles set status='active' where id in ('$E','$U');
insert into spots(id,name,status) values ('sp-1','spot','approved');
insert into jump_videos(id,user_id,spot_id,video_url) values ('v-e','$E','sp-1','u');
insert into jump_video_comments(id,video_id,user_id,text) values ('c-e','v-e','$E','nasty'), ('c-u','v-e','$U','mine');
SQL

# reports
t "anon cannot report" fail "set role anon; insert into reports(reporter_id,target_type,target_id,reason) values ('$U','video','v-e','spam');"
t "user reports a video" ok "$(as $U) insert into reports(target_type,target_id,target_user_id,reason,details,context) values ('video','v-e','$E','sexual','x','{\"excerpt\":\"x\"}');"
eq "reporter_id defaults to the caller" "select reporter_id from reports limit 1" "$U"
t "same open report twice is refused" fail "$(as $U) insert into reports(target_type,target_id,reason) values ('video','v-e','spam');"
t "cannot report as someone else" fail "$(as $U) insert into reports(reporter_id,target_type,target_id,reason) values ('$E','video','v-e','spam');"
t "cannot file a pre-reviewed report" fail "$(as $U) insert into reports(target_type,target_id,reason,status) values ('comment','c-e','hate','dismissed');"
t "bad target_type refused" fail "$(as $U) insert into reports(target_type,target_id,reason) values ('planet','x','spam');"
t "bad reason refused" fail "$(as $U) insert into reports(target_type,target_id,reason) values ('comment','c-e','boring');"
t "user reports a comment" ok "$(as $U) insert into reports(target_type,target_id,target_user_id,reason,context) values ('comment','c-e','$E','harassment','{\"video_id\":\"v-e\"}');"
eq "reporter sees own reports" "$(as $U) select count(*) from reports" "2"
eq "others see none" "$(as $E) select count(*) from reports" "0"
eq "admin sees all" "$(as $A) select count(*) from reports" "2"
t "reporter cannot close their report" ok "$(as $U) update reports set status='dismissed';"
eq "  ...nothing changed" "select count(*) from reports where status='open'" "2"
t "admin dismisses a report" ok "$(as $A) update reports set status='dismissed', reviewed_by='$A', reviewed_at=now() where target_type='video';"
eq "  ...dismissed" "select status||','||reviewed_by from reports where target_type='video'" "dismissed,$A"
t "after dismissal the same target can be reported again" ok "$(as $U) insert into reports(target_type,target_id,reason) values ('video','v-e','spam');"

# blocks
t "user blocks E" ok "$(as $U) insert into user_blocks(blocked_id) values ('$E');"
t "cannot block yourself" fail "$(as $U) insert into user_blocks(blocked_id) values ('$U');"
t "cannot insert a block for someone else" fail "$(as $E) insert into user_blocks(blocker_id,blocked_id) values ('$U','$A');"
eq "blocks are private" "$(as $E) select count(*) from user_blocks" "0"
eq "blocker sees own block" "$(as $U) select count(*) from user_blocks" "1"
eq "blocked user's reel hidden from blocker" "$(as $U) select count(*) from jump_videos where id='v-e'" "0"
eq "blocked user's comment hidden from blocker" "$(as $U) select string_agg(id,',') from jump_video_comments" "c-u"
eq "others still see it" "$(as $A) select count(*) from jump_video_comments" "2"
eq "anon still sees it" "set role anon; select count(*) from jump_videos" "1"

# comment deletion
t "owner deletes own comment" ok "$(as $U) delete from jump_video_comments where id='c-u';"
eq "  ...gone" "select count(*) from jump_video_comments where id='c-u'" "0"
t "non-owner delete is a no-op" ok "$(as $U) delete from jump_video_comments where id='c-e';"
eq "  ...still there" "select count(*) from jump_video_comments where id='c-e'" "1"
t "admin removes the reported comment" ok "$(as $A) delete from jump_video_comments where id='c-e';"
eq "  ...gone" "select count(*) from jump_video_comments where id='c-e'" "0"

# unblock
t "user unblocks" ok "$(as $U) delete from user_blocks where blocked_id='$E';"
eq "reel visible again" "$(as $U) select count(*) from jump_videos where id='v-e'" "1"

# account deletion (024) removes the user's reports and blocks
$P -c "insert into user_blocks(blocker_id,blocked_id) values ('$U','$E'), ('$E','$U');" >/dev/null
t "delete account U" ok "set role service_role; select delete_account_data('$U');"
eq "U's reports gone" "select count(*) from reports where reporter_id='$U'" "0"
eq "blocks by or of U gone" "select count(*) from user_blocks" "0"

echo "TOTAL pass=$pass fail=$fail"
[ $fail -eq 0 ]
