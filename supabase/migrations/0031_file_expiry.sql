-- Phase 4: files are kept for 6 months after their project closes, then deleted from storage.
-- DRAFT until the owner approves.
--  - projects.closed_at records when a project closed (set by a trigger, so any way of closing counts).
--  - Files in a closed project get an expiry date: closed_at + 6 months (one place: portal.file_retention()).
--  - A scheduled job deletes the stored bytes of due files and marks the record expired_at.
--    The record, the project and the download log stay; the file lists show a plain note instead of the file.
--  - Expired files can no longer be downloaded.

alter table portal.projects add column closed_at timestamptz;
alter table portal.documents add column expired_at timestamptz;

update portal.projects set closed_at = now() where phase = 'closed' and closed_at is null;

create function portal.file_retention() returns interval
language sql
immutable
set search_path = ''
as $$ select interval '6 months' $$;

create function portal.set_project_closed_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.phase = 'closed' and old.phase <> 'closed' then
    new.closed_at := now();
  elsif new.phase <> 'closed' then
    new.closed_at := null;
  end if;
  return new;
end;
$$;
create trigger projects_set_closed_at before update of phase on portal.projects
  for each row execute function portal.set_project_closed_at();

-- Downloads stop once a file has expired.
create or replace function portal.authorize_download(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := nullif(p ->> 'personId', '')::uuid;
  admin_id uuid := nullif(p ->> 'adminId', '')::uuid;
  d portal.documents;
begin
  select * into d from portal.documents
   where id = (p ->> 'documentId')::uuid and status = 'ready' and expired_at is null;
  if not found then perform portal.err('not_found'); end if;
  if person is not null then
    if not exists (select 1 from portal.people where id = person and active and organization_id = d.organization_id) then
      perform portal.err('not_found');
    end if;
  elsif admin_id is not null then
    if not exists (select 1 from portal.admins where id = admin_id and active) then perform portal.err('forbidden'); end if;
  else
    perform portal.err('forbidden');
  end if;
  insert into portal.document_downloads (document_id, organization_id, person_id, admin_id, created_at)
  values (d.id, d.organization_id, person, admin_id, portal.p_now(p));
  return jsonb_build_object('r2Key', d.r2_key, 'name', d.display_name, 'contentType', d.content_type);
end;
$$;

-- Both lists now also say when a file expires (closed projects only) and when it was removed.
create or replace function portal.client_list_documents(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'folder', d.folder, 'name', d.display_name, 'size', d.size_bytes,
           'contentType', d.content_type, 'readOnly', d.read_only, 'addedAt', d.ready_at,
           'projectId', d.project_id, 'projectName', pr.name, 'projectPhase', pr.phase,
           'expiresAt', pr.closed_at + portal.file_retention(), 'expiredAt', d.expired_at)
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
           'projectId', d.project_id, 'projectName', pr.name, 'projectPhase', pr.phase,
           'expiresAt', pr.closed_at + portal.file_retention(), 'expiredAt', d.expired_at)
         order by d.ready_at desc), '[]'::jsonb)
    from portal.documents d
    left join portal.projects pr on pr.id = d.project_id
   where d.organization_id = (p ->> 'organizationId')::uuid and d.status = 'ready'
     and exists (select 1 from portal.admins a where a.id = (p ->> 'adminId')::uuid and a.active);
$$;

-- For the scheduled job: files whose project closed more than 6 months ago and are still stored.
create function portal.files_due_for_removal(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'r2Key', x.r2_key)), '[]'::jsonb)
    from (select d.id, d.r2_key
            from portal.documents d
            join portal.projects pr on pr.id = d.project_id
           where d.status = 'ready' and d.expired_at is null
             and pr.phase = 'closed' and pr.closed_at + portal.file_retention() <= portal.p_now(p)
           order by pr.closed_at
           limit 50) x;
$$;

-- The job calls this after the stored file is deleted.
create function portal.mark_file_expired(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  d portal.documents;
begin
  update portal.documents set expired_at = portal.p_now(p)
   where id = (p ->> 'documentId')::uuid and status = 'ready' and expired_at is null
   returning * into d;
  if not found then return jsonb_build_object('ok', false); end if;
  insert into portal.activity_log (organization_id, event, target_type, target_id, details)
  values (d.organization_id, 'file_expired', 'document', d.id, jsonb_build_object('folder', d.folder));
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
