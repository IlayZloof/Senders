-- Rollback for 024_delete_account.sql: removes delete_account_data(uuid).
-- The Worker's POST /api/account/delete then answers 500 until 024 is applied again.
drop function if exists public.delete_account_data(uuid);
notify pgrst, 'reload schema';
