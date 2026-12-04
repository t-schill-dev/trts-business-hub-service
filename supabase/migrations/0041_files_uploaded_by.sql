-- Files: who uploaded each file, and a client removes only their own. DRAFT until the owner approves; do not apply before then.
--  - client_list_documents and admin_list_documents also return uploadedByRole ('client' or 'owner'),
--    uploadedBy (the person's name, or email when no name is set) and, for clients, mine.
--  - client_remove_document now only removes a file the same person uploaded (before: any file in
--    "From you"). Owner removal is unchanged: the owner can remove any file.
-- Replaces three functions; no table or row is changed.

create or replace function portal.client_list_documents(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'folder', d.folder, 'name', d.display_name, 'size', d.size_bytes,
           'contentType', d.content_type, 'readOnly', d.read_only, 'addedAt', d.ready_at,
           'projectId', d.project_id, 'projectName', pr.name, 'projectPhase', pr.phase,
           'uploadedByRole', case when d.uploaded_by_person is not null then 'client' else 'owner' end,
           'uploadedBy', case when d.uploaded_by_person is not null then coalesce(nullif(up.display_name, ''), up.email) end,
           'mine', d.uploaded_by_person = pe.id)
         order by d.ready_at desc), '[]'::jsonb)
    from portal.documents d
    join portal.people pe on pe.organization_id = d.organization_id
    left join portal.people up on up.id = d.uploaded_by_person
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
           'projectId', d.project_id, 'projectName', pr.name, 'projectPhase', pr.phase,
           'uploadedByRole', case when d.uploaded_by_person is not null then 'client' else 'owner' end,
           'uploadedBy', case when d.uploaded_by_person is not null then coalesce(nullif(up.display_name, ''), up.email) end,
           'mine', d.uploaded_by_admin is not null)
         order by d.ready_at desc), '[]'::jsonb)
    from portal.documents d
    left join portal.people up on up.id = d.uploaded_by_person
    left join portal.projects pr on pr.id = d.project_id
   where d.organization_id = (p ->> 'organizationId')::uuid and d.status = 'ready'
     and exists (select 1 from portal.admins a where a.id = (p ->> 'adminId')::uuid and a.active);
$$;

create or replace function portal.client_remove_document(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  d portal.documents;
begin
  select dd.* into d
    from portal.documents dd
    join portal.people pe on pe.organization_id = dd.organization_id
   where dd.id = (p ->> 'documentId')::uuid and pe.id = person and pe.active
     and dd.status = 'ready' and dd.folder = 'from_client' and not dd.read_only
     and dd.uploaded_by_person = person
   for update of dd;
  if not found then perform portal.err('not_found'); end if;
  update portal.documents set status = 'removed' where id = d.id;
  if d.upload_item_id is not null then
    update portal.upload_request_items
       set status = 'still_needed', received_at = null, document_id = null
     where id = d.upload_item_id and document_id = d.id;
    perform portal.sync_upload_step((select step_id from portal.upload_request_items where id = d.upload_item_id), null);
  end if;
  insert into portal.activity_log (organization_id, actor_person_id, event, target_type, target_id, details)
  values (d.organization_id, person, 'file_removed_by_client', 'document', d.id,
          jsonb_build_object('folder', d.folder));
  return jsonb_build_object('r2Key', d.r2_key);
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
