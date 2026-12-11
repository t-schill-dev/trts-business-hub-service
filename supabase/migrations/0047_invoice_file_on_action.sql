-- An invoice sent as a file: the action remembers which file (actions.document_id), the file gets its own
-- "Invoices" group in Files (documents.purpose 'invoice', owner folder), and the step can show the file by name.
-- A removed file simply drops off the action (the action stays, without a file).
-- Replaces portal.admin_begin_upload (latest: 0030), portal.action_json and portal.admin_send_step_action (latest: 0046).

alter table portal.documents drop constraint documents_purpose_folder;
alter table portal.documents drop constraint documents_purpose_check;
alter table portal.documents add constraint documents_purpose_check check (purpose in ('proposal', 'signed_agreement', 'invoice'));
alter table portal.documents add constraint documents_purpose_folder check (
  purpose is null
  or (purpose in ('proposal', 'invoice') and folder = 'from_owner')
  or (purpose = 'signed_agreement' and folder = 'signed'));

alter table portal.actions add column document_id uuid references portal.documents (id) on delete set null;

create or replace function portal.admin_begin_upload(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  purpose text := nullif(p ->> 'purpose', '');
  fld text := coalesce(case purpose when 'proposal' then 'from_owner' when 'invoice' then 'from_owner' when 'signed_agreement' then 'signed' end,
                       p ->> 'folder');
  doc_id uuid := gen_random_uuid();
begin
  if not exists (select 1 from portal.admins where id = admin_id and active) then
    perform portal.err('forbidden');
  end if;
  if fld not in ('from_owner', 'signed') then perform portal.err('bad_folder'); end if;
  if not exists (select 1 from portal.organizations where id = org) then perform portal.err('not_found'); end if;
  insert into portal.documents (id, organization_id, project_id, folder, purpose, display_name, r2_key,
                                size_bytes, content_type, read_only, uploaded_by_admin, created_at)
  values (doc_id, org,
          (select pr.id from portal.projects pr where pr.organization_id = org
            order by (pr.phase <> 'closed') desc, pr.created_at desc limit 1),
          fld, purpose, p ->> 'displayName', p ->> 'r2Key', (p ->> 'sizeBytes')::bigint, p ->> 'contentType',
          fld = 'signed', admin_id, portal.p_now(p));
  return jsonb_build_object('documentId', doc_id);
end;
$$;

create or replace function portal.action_json(a portal.actions) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', a.id, 'kind', a.kind, 'title', a.title, 'note', a.note, 'linkUrl', a.link_url,
    'dueOn', a.due_on, 'createdAt', a.created_at, 'stepId', a.step_id, 'documentId', a.document_id,
    'fileName', (select d.display_name from portal.documents d where d.id = a.document_id and d.status = 'ready'),
    'status', case
      when a.status = 'open' and a.step_id is not null
           and exists (select 1 from portal.steps s where s.id = a.step_id and s.status in ('done', 'skipped')) then 'done'
      else a.status end,
    'closedAt', case
      when a.status = 'open' and a.step_id is not null
           and exists (select 1 from portal.steps s where s.id = a.step_id and s.status in ('done', 'skipped'))
        then (select coalesce(s.completed_at, s.updated_at) from portal.steps s where s.id = a.step_id)
      else a.closed_at end,
    'closedBy', case
      when a.closed_by_person is not null then 'client'
      when a.closed_by_admin is not null then 'owner'
      when a.status = 'open' and a.step_id is not null
           and exists (select 1 from portal.steps s where s.id = a.step_id and s.status in ('done', 'skipped')) then 'owner' end);
$$;

create or replace function portal.admin_send_step_action(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  s portal.steps;
  org uuid;
  a portal.actions;
  k text;
begin
  if not exists (select 1 from portal.admins where id = admin_id and active) then perform portal.err('forbidden'); end if;
  select st.* into s from portal.steps st where st.id = (p ->> 'stepId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  select pr.organization_id into org from portal.projects pr where pr.id = s.project_id;
  if s.status <> 'open' or s.type = 'info' then perform portal.err('wrong_step_type'); end if;
  if nullif(p ->> 'documentId', '') is not null
     and not exists (select 1 from portal.documents d where d.id = (p ->> 'documentId')::uuid and d.organization_id = org and d.status = 'ready')
    then perform portal.err('not_found'); end if;
  if s.type = 'external_link' and s.link is null and s.link_slot is distinct from 'deposit_invoice' then perform portal.err('link_missing'); end if;
  -- one open action per step
  select x.* into a from portal.actions x where x.step_id = s.id and x.status = 'open' limit 1;
  if found then return portal.action_json(a); end if;
  k := case when s.link_slot = 'deposit_invoice' then 'invoice' when s.type = 'upload_request' then 'documents' else 'other' end;
  insert into portal.actions (organization_id, project_id, kind, title, note, link_url, step_id, document_id, created_by_admin, created_at)
  values (org, s.project_id, k, s.title, s.body, s.link, s.id, nullif(p ->> 'documentId', '')::uuid, admin_id, portal.p_now(p))
  returning * into a;
  perform portal.log_activity(org, admin_id, 'action_sent', 'action', a.id, jsonb_build_object('kind', a.kind, 'title', a.title, 'step', s.id));
  return portal.action_json(a);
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
end $$;
