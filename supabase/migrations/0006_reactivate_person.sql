-- Reactivate a removed person (undo "Remove access").
-- Keeps the same person row, so the email stays unique and the history stays intact.
-- Refuses if the client is closed, the person is already active, or the people limit is full.

create function portal.admin_reactivate_person(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person portal.people;
  org portal.organizations;
  active_count integer;
begin
  select * into person from portal.people where id = (p ->> 'personId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;

  select * into org from portal.organizations where id = person.organization_id for update;
  if org.status = 'closed' then perform portal.err('client_closed'); end if;
  if person.active then perform portal.err('already_active'); end if;
  if exists (select 1 from portal.admins a where a.email = person.email) then
    perform portal.err('email_in_use');
  end if;

  select count(*) into active_count from portal.people where organization_id = org.id and active;
  if active_count >= org.people_limit then perform portal.err('people_limit'); end if;

  update portal.people set active = true where id = person.id;
  perform portal.log_activity(org.id, (p ->> 'adminId')::uuid, 'person_reactivated', 'person', person.id);
  return jsonb_build_object('ok', true);
end;
$$;

-- Same grants as 0005: only the API's service role may run it.
revoke all on function portal.admin_reactivate_person(jsonb) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function portal.admin_reactivate_person(jsonb) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function portal.admin_reactivate_person(jsonb) to service_role;
  end if;
end
$$;
