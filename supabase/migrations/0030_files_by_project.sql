-- Phase 4: files belong to the client's project. DRAFT until the owner approves.
--  - A file uploaded while the client has a project is tied to it (already so for uploads
--    since 0027); a proposal sent before any project exists has no project yet.
--  - When a project is created, the organization's files with no project move onto it
--    (the proposal and anything else added while they were still a lead).
--  - Existing files with no project move onto the organization's current project.
--  - The file lists say which project each file is in, so screens can group them.
--  - A client with only closed projects: new owner uploads go to the latest project.

create index documents_project_idx on portal.documents (project_id);

update portal.documents d
   set project_id = (select p.id from portal.projects p
                      where p.organization_id = d.organization_id
                      order by (p.phase <> 'closed') desc, p.created_at desc limit 1)
 where d.project_id is null
   and exists (select 1 from portal.projects p where p.organization_id = d.organization_id);

create function portal.adopt_lead_documents() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  update portal.documents set project_id = new.id
   where organization_id = new.organization_id and project_id is null;
  return new;
end;
$$;
create trigger projects_adopt_documents after insert on portal.projects
  for each row execute function portal.adopt_lead_documents();

create or replace function portal.admin_begin_upload(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  purpose text := nullif(p ->> 'purpose', '');
  fld text := coalesce(case purpose when 'proposal' then 'from_owner' when 'signed_agreement' then 'signed' end,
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

create or replace function portal.client_list_documents(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'folder', d.folder, 'name', d.display_name, 'size', d.size_bytes,
           'contentType', d.content_type, 'readOnly', d.read_only, 'addedAt', d.ready_at,
           'projectId', d.project_id, 'projectName', pr.name, 'projectPhase', pr.phase)
         order by d.ready_at desc), '[]'::jsonb)
    from portal.documents d
    join portal.people pe on pe.organization_id = d.organization_id
    left join portal.projects pr on pr.id = d.project_id
   where pe.id = (p ->> 'personId')::uuid and pe.active and d.status = 'ready';
$$;

create or replace function portal.admin_list_documents(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'folder', d.folder, 'name', d.display_name, 'size', d.size_bytes,
           'contentType', d.content_type, 'readOnly', d.read_only, 'addedAt', d.ready_at,
           'projectId', d.project_id, 'projectName', pr.name, 'projectPhase', pr.phase)
         order by d.ready_at desc), '[]'::jsonb)
    from portal.documents d
    left join portal.projects pr on pr.id = d.project_id
   where d.organization_id = (p ->> 'organizationId')::uuid and d.status = 'ready'
     and exists (select 1 from portal.admins a where a.id = (p ->> 'adminId')::uuid and a.active);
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
