-- Settings, Team and roles: the owner sees the staff accounts and can add or
-- remove the assistant. Also shows four more client actions on the contact
-- timeline (step skipped, link opened, review confirmed, document received).
-- No new tables. Only the API (service role) calls these; every write checks
-- the owner role again here.

create or replace function portal.crm_portal_event(e text) returns boolean
language sql
immutable
set search_path = ''
as $$
  select e in ('client_created', 'invitation_sent', 'invitation_resent', 'person_added',
               'person_removed', 'person_reactivated', 'step_done', 'step_skipped',
               'step_reopened', 'step_link_opened', 'step_acknowledged', 'item_received',
               'phase_changed', 'approver_changed', 'comment_added', 'client_archived',
               'client_restored');
$$;

create function portal.staff_list(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', a.id, 'email', a.email, 'role', a.role, 'active', a.active, 'createdAt', a.created_at,
      'hasSignedIn', a.auth_user_id is not null,
      'lastSignInAt', (select max(l.created_at) from portal.sign_in_log l
                        where l.admin_id = a.id and l.event = 'signed_in'))
      order by (a.role = 'owner') desc, a.active desc, a.created_at), '[]'::jsonb)
  from portal.admins a;
$$;

-- Add an assistant by email. They sign in with an email code, then set up an
-- authenticator app before they see anything. A removed assistant is given
-- access back on the same row.
create function portal.staff_add_assistant(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  owner_id uuid := (p ->> 'adminId')::uuid;
  new_email text := lower(trim(p ->> 'email'));
  existing portal.admins;
  staff_id uuid;
begin
  perform portal.require_owner(owner_id);
  if new_email is null or new_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(new_email) > 254 then
    perform portal.err('invalid_input');
  end if;
  -- sign-in looks for a client first, so one email can't be both
  if exists (select 1 from portal.people x where x.email = new_email and x.active) then
    perform portal.err('email_in_use');
  end if;
  select * into existing from portal.admins where email = new_email;
  if found then
    if existing.active then perform portal.err('already_staff'); end if;
    if existing.role <> 'assistant' then perform portal.err('forbidden'); end if;
    update portal.admins set active = true where id = existing.id;
    staff_id := existing.id;
  else
    insert into portal.admins (email, role) values (new_email, 'assistant') returning id into staff_id;
  end if;
  perform portal.log_activity(null, owner_id, 'staff_added', 'admin', staff_id);
  return jsonb_build_object('id', staff_id);
end;
$$;

-- Remove an assistant's access (takes effect on their next request). Owners
-- can't be removed here, so the owner can never lock themselves out.
create function portal.staff_remove(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  owner_id uuid := (p ->> 'adminId')::uuid;
  target portal.admins;
begin
  perform portal.require_owner(owner_id);
  select * into target from portal.admins where id = (p ->> 'staffId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  if target.role <> 'assistant' then perform portal.err('forbidden'); end if;
  update portal.admins set active = false where id = target.id;
  perform portal.log_activity(null, owner_id, 'staff_removed', 'admin', target.id);
  return jsonb_build_object('authUserId', target.auth_user_id);
end;
$$;

do $$
declare f text;
begin
  foreach f in array array['portal.staff_list(jsonb)', 'portal.staff_add_assistant(jsonb)', 'portal.staff_remove(jsonb)'] loop
    execute format('revoke all on function %s from public', f);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon, authenticated', f);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', f);
    end if;
  end loop;
end
$$;
