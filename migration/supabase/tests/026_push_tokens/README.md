Offline test for migration 026 (push_tokens, owner-only RLS, cascade with account deletion 024).
Never run against the live project.

  PGPORT=55433 ./run_tests.sh    # local PG17, superuser "postgres", socket /tmp
