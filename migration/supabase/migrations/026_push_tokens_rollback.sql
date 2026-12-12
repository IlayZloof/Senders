-- Rollback for 026_push_tokens.sql: drops push_tokens (all device registrations are lost; the apps
-- register again on next start once 026 is back).
drop table if exists public.push_tokens;
notify pgrst, 'reload schema';
