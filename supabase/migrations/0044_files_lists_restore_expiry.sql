-- Files: put back two fields the file lists lost. DRAFT until the owner approves; do not apply before then.
-- Migrations 0041 and 0042 rewrote the two list functions from the 0030 version, so the lists stopped
-- returning expiresAt and expiredAt (added in 0031). This keeps everything 0042 returns and adds those two
-- back. Replaces two functions; no table or row is changed.

create or replace function portal.client_list_documents(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'folder', d.folder, 'name', d.display_name, 'size', d.size_bytes,
           'contentType', d.content_type, 'readOnly', d.read_only, 'addedAt', d.ready_at,
           'projectId', d.project_id, 'projectName', pr.name, 'projectPhase', pr.phase,
           'expiresAt', pr.closed_at + portal.file_retention(), 'expiredAt', d.expired_at,
           'uploadedByRole', case when d.uploaded_by_person is not null then 'client' else 'owner' end,
           'uploadedBy', case when d.uploaded_by_person is not null then coalesce(nullif(up.display_name, ''), up.email) end,
           'mine', coalesce(d.uploaded_by_person = pe.id, false), 'purpose', d.purpose)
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
           'expiresAt', pr.closed_at + portal.file_retention(), 'expiredAt', d.expired_at,
           'uploadedByRole', case when d.uploaded_by_person is not null then 'client' else 'owner' end,
           'uploadedBy', case when d.uploaded_by_person is not null then coalesce(nullif(up.display_name, ''), up.email) end,
           'mine', d.uploaded_by_admin is not null, 'purpose', d.purpose)
         order by d.ready_at desc), '[]'::jsonb)
    from portal.documents d
    left join portal.people up on up.id = d.uploaded_by_person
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
