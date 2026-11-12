-- Supabase's "turn on RLS for new tables" helper, public.rls_auto_enable(),
-- runs as its owner (SECURITY DEFINER) and could be called by anyone through
-- the public API (/rest/v1/rpc/rls_auto_enable). Only the database's own
-- event trigger needs it, so nobody else may run it. Flagged by the Supabase
-- security advisor on 2026-11-12. Skipped where the function or roles do not
-- exist (for example in the local test database).
do $$
begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public;
    if exists (select 1 from pg_roles where rolname = 'anon') then
      revoke execute on function public.rls_auto_enable() from anon, authenticated;
    end if;
  end if;
end
$$;
