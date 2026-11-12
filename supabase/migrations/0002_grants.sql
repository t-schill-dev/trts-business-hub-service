-- Grants for the hosted Supabase project. Skipped where these roles do not
-- exist (for example in the local test database).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on schema portal from anon, authenticated;
    revoke all on all tables in schema portal from anon, authenticated;
    revoke all on all sequences in schema portal from anon, authenticated;
    alter default privileges in schema portal revoke all on tables from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant usage on schema portal to service_role;
    grant select, insert, update, delete on all tables in schema portal to service_role;
    grant usage, select on all sequences in schema portal to service_role;
    alter default privileges in schema portal
      grant select, insert, update, delete on tables to service_role;
  end if;
end
$$;
