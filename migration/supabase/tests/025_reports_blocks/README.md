Offline test for migration 025 (reports, user_blocks, hide-blocked policies, owner/admin
comment deletion) and its interaction with 024 (account deletion removes reports/blocks).
Never run against the live project.

Uses the live-schema fixtures from ../020_enforce_user_approval + migration 020.

  PGPORT=55433 ./run_tests.sh    # local PG17, superuser "postgres", socket /tmp
