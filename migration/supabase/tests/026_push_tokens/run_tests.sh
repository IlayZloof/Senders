#!/bin/bash
# Offline test for 026_push_tokens.sql. Never run against the live project.
# Usage: PGPORT=55433 ./run_tests.sh   (needs a local Postgres 17 superuser "postgres", socket in /tmp)
set -u
cd "$(dirname "$0")"
PORT=${PGPORT:-55433}
ADM="psql -h /tmp -p $PORT -U postgres -v ON_ERROR_STOP=1 -q -At"
$ADM -d postgres -c "drop database if exists t026" -c "create database t026" >/dev/null
P="$ADM -d t026"
S=../020_enforce_user_approval
$P -f $S/00_stub.sql -f $S/01_live.sql -f $S/02_live_funcs.sql >/dev/null
$P -f ../../migrations/020_enforce_user_approval.sql >/dev/null 2>&1 || { echo "020 failed"; exit 1; }
$P -f ../../migrations/026_push_tokens.sql >/dev/null && $P -f ../../migrations/026_push_tokens.sql >/dev/null || { echo "026 failed"; exit 1; }
$P -f ../../migrations/024_delete_account.sql >/dev/null || { echo "024 failed"; exit 1; }

E=00000000-0000-0000-0000-00000000000e
U=00000000-0000-0000-0000-0000000000c1
T1=tok-u-aaaaaaaaaaaaaaaaaaaaaaaa
T2=tok-e-aaaaaaaaaaaaaaaaaaaaaaaa
pass=0; fail=0
as() { echo "set role authenticated; select set_config('request.jwt.claims', '{\"sub\":\"$1\",\"role\":\"authenticated\"}', false);"; }
t() { out=$($P -c "$3" 2>&1); rc=$?
  if { [ "$2" = ok ] && [ $rc -eq 0 ]; } || { [ "$2" = fail ] && [ $rc -ne 0 ]; }; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1 (rc=$rc) $out"; fail=$((fail+1)); fi; }
q() { $P -c "$1" | tail -1; }
eq() { v=$(q "$2"); if [ "$v" = "$3" ]; then echo "PASS  $1 = $v"; pass=$((pass+1)); else echo "FAIL  $1 = $v (expected $3)"; fail=$((fail+1)); fi; }

$P -c "insert into auth.users(id,email) values ('$U','u@x.com'); update profiles set status='active' where id in ('$E','$U');" >/dev/null

t "anon cannot read tokens" fail "set role anon; select * from push_tokens;"
t "user adds own token" ok "$(as $U) insert into push_tokens(token,user_id,platform) values ('$T1','$U','android');"
t "user cannot add a token for someone else" fail "$(as $U) insert into push_tokens(token,user_id,platform) values ('$T2','$E','android');"
t "bad platform refused" fail "$(as $U) insert into push_tokens(token,user_id,platform) values ('tok-x-aaaaaaaaaaaaaaaaaaaaaaaa','$U','windows');"
$P -c "insert into push_tokens(token,user_id,platform) values ('$T2','$E','ios');" >/dev/null
eq "user sees only own tokens" "$(as $U) select string_agg(token,',') from push_tokens" "$T1"
t "user cannot delete others' tokens (no-op)" ok "$(as $U) delete from push_tokens where token='$T2';"
eq "  ...still there" "select count(*) from push_tokens where token='$T2'" "1"
t "user deletes own token" ok "$(as $U) delete from push_tokens where token='$T1';"
eq "  ...gone" "select count(*) from push_tokens where token='$T1'" "0"
t "service_role upserts (Worker)" ok "set role service_role; insert into push_tokens(token,user_id,platform) values ('$T1','$U','android') on conflict (token) do update set updated_at=now();"
t "account deletion" ok "set role service_role; select delete_account_data('$U');"
eq "tokens removed with the account" "select count(*) from push_tokens where user_id='$U'" "0"

echo "TOTAL pass=$pass fail=$fail"
[ $fail -eq 0 ]
