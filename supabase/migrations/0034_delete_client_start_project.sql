-- Delete a client or lead for good, start a project for an existing client, and contact people.
-- DRAFT until the owner replies "apply 34". Nothing here runs before then.
--  - admin_client_delete_summary: what a delete would remove (counts), for the warning screen.
--  - admin_delete_client: removes the organization and everything attached to it, in a safe order:
--    downloads, files, step comments, steps, notes, projects, CRM rows, team messages, activity,
--    sign-in log, people. Returns the storage keys and sign-in ids so the API can delete the
--    stored files and end the sessions. Owner only. Cannot be undone.
--  - The audit tables (activity log, sign-in log, step comments) refuse every change. A delete has to
--    remove a client's rows from them, so refuse_change() now lets a change through only while the
--    delete function has switched on a transaction-local setting (portal.allow_purge). Nothing else
--    can set it. A single 'client_deleted' line with no client attached stays in the activity log.
--  - admin_start_project: a new project (with onboarding steps) for a client that has none open,
--    e.g. a restored client or one added without the pipeline. Marks any open deal Won.
--  - crm_add_contact / crm_update_contact / crm_remove_contact: people on the CRM record (notes
--    only until invited to the portal).
-- Adds functions only; no existing row is changed.

create or replace function portal.refuse_change() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if coalesce(current_setting('portal.allow_purge', true), '') = 'on' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  raise exception 'portal:append_only';
end;
$$;

create function portal.admin_client_delete_summary(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  org portal.organizations;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  select * into org from portal.organizations where id = org_id;
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object(
    'name', org.name,
    'lifecycle', org.lifecycle,
    'people', (select count(*) from portal.people where organization_id = org_id),
    'projects', (select count(*) from portal.projects where organization_id = org_id),
    'openProjects', (select count(*) from portal.projects where organization_id = org_id and phase <> 'closed'),
    'files', (select count(*) from portal.documents where organization_id = org_id and status = 'ready'),
    'deals', (select count(*) from portal.crm_deals where organization_id = org_id),
    'contacts', (select count(*) from portal.crm_contacts where organization_id = org_id));
end;
$$;

create function portal.admin_delete_client(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  org portal.organizations;
  keys jsonb;
  auths jsonb;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  select * into org from portal.organizations where id = org_id for update;
  if not found then perform portal.err('not_found'); end if;

  perform set_config('portal.allow_purge', 'on', true);
  keys := coalesce((select jsonb_agg(r2_key) from portal.documents where organization_id = org_id), '[]'::jsonb);
  auths := coalesce((select jsonb_agg(auth_user_id) from portal.people
                      where organization_id = org_id and auth_user_id is not null), '[]'::jsonb);

  delete from portal.document_downloads
   where organization_id = org_id
      or person_id in (select id from portal.people where organization_id = org_id);
  update portal.upload_request_items set document_id = null
   where document_id in (select id from portal.documents where organization_id = org_id);
  delete from portal.documents where organization_id = org_id;
  delete from portal.step_comments where organization_id = org_id;
  delete from portal.steps where project_id in (select id from portal.projects where organization_id = org_id);
  delete from portal.private_notes where organization_id = org_id;
  delete from portal.projects where organization_id = org_id;
  delete from portal.crm_deal_stage_history
   where deal_id in (select id from portal.crm_deals where organization_id = org_id);
  delete from portal.crm_deals where organization_id = org_id;
  delete from portal.crm_tasks where organization_id = org_id;
  delete from portal.crm_timeline where organization_id = org_id;
  delete from portal.crm_bookings where organization_id = org_id;
  delete from portal.crm_contacts where organization_id = org_id;
  delete from portal.team_messages where organization_id = org_id;
  delete from portal.activity_log
   where organization_id = org_id
      or actor_person_id in (select id from portal.people where organization_id = org_id);
  delete from portal.sign_in_log
   where organization_id = org_id
      or person_id in (select id from portal.people where organization_id = org_id);
  delete from portal.people where organization_id = org_id;
  delete from portal.organizations where id = org_id;
  perform set_config('portal.allow_purge', 'off', true);
  insert into portal.activity_log (actor_admin_id, event, target_type, details)
  values ((p ->> 'adminId')::uuid, 'client_deleted', 'organization',
          jsonb_build_object('name', org.name, 'lifecycle', org.lifecycle));

  return jsonb_build_object('name', org.name, 'r2Keys', keys, 'authUserIds', auths);
end;
$$;

create function portal.admin_start_project(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org_id uuid := (p ->> 'organizationId')::uuid;
  org portal.organizations;
  approver uuid := (p ->> 'approverPersonId')::uuid;
  project_id uuid;
  deal portal.crm_deals;
begin
  perform portal.require_owner(admin_id);
  select * into org from portal.organizations where id = org_id for update;
  if not found then perform portal.err('not_found'); end if;
  if org.lifecycle = 'lead' then perform portal.err('not_a_client'); end if;
  if org.archived_at is not null then perform portal.err('client_archived'); end if;
  if exists (select 1 from portal.projects where organization_id = org_id and phase <> 'closed') then
    perform portal.err('project_open');
  end if;
  if not exists (select 1 from portal.people where id = approver and organization_id = org_id and active) then
    perform portal.err('approver_required');
  end if;

  insert into portal.projects (organization_id, name, approver_person_id)
  values (org_id, trim(p -> 'project' ->> 'name'), approver)
  returning id into project_id;
  perform portal.insert_steps(project_id, coalesce(p -> 'steps', '[]'::jsonb));
  perform portal.log_activity(org_id, admin_id, 'project_started', 'project', project_id,
    jsonb_build_object('name', trim(p -> 'project' ->> 'name')));

  for deal in
    select * from portal.crm_deals
     where organization_id = org_id and stage not in ('won', 'lost')
     order by created_at limit 1
  loop
    update portal.crm_deals set stage = 'won', won_at = portal.p_now(p) where id = deal.id;
    insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by)
    values (deal.id, deal.stage, 'won', admin_id);
  end loop;

  return jsonb_build_object('projectId', project_id);
end;
$$;

create function portal.crm_add_contact(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  new_id uuid;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  if not exists (select 1 from portal.organizations where id = org_id) then perform portal.err('not_found'); end if;
  insert into portal.crm_contacts (organization_id, name, email, title, phone, is_main)
  values (org_id, trim(p ->> 'name'), nullif(lower(trim(p ->> 'email')), ''), nullif(trim(p ->> 'title'), ''),
          nullif(trim(p ->> 'phone'), ''),
          not exists (select 1 from portal.crm_contacts where organization_id = org_id))
  returning id into new_id;
  return jsonb_build_object('id', new_id);
end;
$$;

create function portal.crm_update_contact(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  update portal.crm_contacts
     set name = trim(p ->> 'name'), email = nullif(lower(trim(p ->> 'email')), ''),
         title = nullif(trim(p ->> 'title'), ''), phone = nullif(trim(p ->> 'phone'), '')
   where id = (p ->> 'contactId')::uuid and organization_id = (p ->> 'organizationId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

create function portal.crm_remove_contact(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  c portal.crm_contacts;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  delete from portal.crm_contacts
   where id = (p ->> 'contactId')::uuid and organization_id = (p ->> 'organizationId')::uuid
  returning * into c;
  if not found then perform portal.err('not_found'); end if;
  -- the main contact goes: the earliest remaining person takes over
  if c.is_main then
    update portal.crm_contacts set is_main = true
     where id = (select id from portal.crm_contacts where organization_id = c.organization_id
                  order by created_at limit 1);
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Same grants block as every earlier migration: only the API's service role may use these.
do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'portal'
  loop
    execute format('revoke all on function %s from public', fn.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon, authenticated', fn.sig);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', fn.sig);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on all tables in schema portal from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on all tables in schema portal to service_role;
  end if;
end
$$;
