-- Phase 4: files and audit. Applied to Supabase 3 December 2026 after the owner approved.
-- File records for client uploads, Saige's files and signed documents. The bytes live
-- in a private R2 bucket under a random key; this table only knows the key.
-- Every download is logged in an append-only table (R11, R12, CRM 4).

create table portal.documents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  project_id uuid references portal.projects (id),
  folder text not null check (folder in ('from_client', 'from_owner', 'signed')),
  display_name text not null check (length(trim(display_name)) > 0 and length(display_name) <= 200),
  -- random key, never built from the file name or the client name
  r2_key text not null unique,
  size_bytes bigint not null check (size_bytes > 0 and size_bytes <= 1073741824),
  content_type text not null check (length(content_type) <= 120),
  -- signed documents and anything else the owner locks: clients cannot replace or delete
  read_only boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'ready', 'removed')),
  upload_item_id uuid references portal.upload_request_items (id),
  uploaded_by_person uuid references portal.people (id),
  uploaded_by_admin uuid references portal.admins (id),
  created_at timestamptz not null default now(),
  ready_at timestamptz,
  constraint documents_one_uploader check ((uploaded_by_person is null) <> (uploaded_by_admin is null)),
  -- signed documents are only ever added by the owner
  constraint documents_signed_owner check (folder <> 'signed' or (uploaded_by_admin is not null and read_only))
);
create index documents_org_idx on portal.documents (organization_id, folder, status);
alter table portal.documents enable row level security;

alter table portal.upload_request_items
  add constraint upload_items_document_fk foreign key (document_id) references portal.documents (id);

create table portal.document_downloads (
  id bigint generated always as identity primary key,
  document_id uuid not null references portal.documents (id),
  organization_id uuid not null references portal.organizations (id),
  person_id uuid references portal.people (id),
  admin_id uuid references portal.admins (id),
  created_at timestamptz not null default now(),
  -- never store the download link itself
  constraint document_downloads_who check ((person_id is null) <> (admin_id is null))
);
create index document_downloads_org_idx on portal.document_downloads (organization_id, created_at);
create index document_downloads_admin_idx on portal.document_downloads (admin_id, created_at);
alter table portal.document_downloads enable row level security;
create trigger document_downloads_append_only
  before update or delete on portal.document_downloads
  for each row execute function portal.refuse_change();

-- Client starts an upload: checks the person belongs to the organization, the item
-- (if any) belongs to their open upload step, and the folder is from_client.
create function portal.client_begin_upload(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  pr portal.projects;
  item portal.upload_request_items;
  doc_id uuid := gen_random_uuid();
begin
  select * into pr from portal.person_project(person);
  if pr.id is null then perform portal.err('not_found'); end if;
  if nullif(p ->> 'itemId', '') is not null then
    select i.* into item from portal.upload_request_items i
      join portal.steps s on s.id = i.step_id
     where i.id = (p ->> 'itemId')::uuid and s.project_id = pr.id
       and s.for_whom = 'client_team' and s.status = 'open';
    if not found then perform portal.err('not_found'); end if;
  end if;
  insert into portal.documents (id, organization_id, project_id, folder, display_name, r2_key,
                                size_bytes, content_type, upload_item_id, uploaded_by_person, created_at)
  values (doc_id, pr.organization_id, pr.id, 'from_client', p ->> 'displayName', p ->> 'r2Key',
          (p ->> 'sizeBytes')::bigint, p ->> 'contentType', item.id, person, portal.p_now(p));
  return jsonb_build_object('documentId', doc_id);
end;
$$;

-- Owner starts an upload for any client (From Saige or Signed documents).
create function portal.admin_begin_upload(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  fld text := p ->> 'folder';
  doc_id uuid := gen_random_uuid();
begin
  if not exists (select 1 from portal.admins where id = admin_id and active) then
    perform portal.err('forbidden');
  end if;
  if fld not in ('from_owner', 'signed') then perform portal.err('bad_folder'); end if;
  if not exists (select 1 from portal.organizations where id = org) then perform portal.err('not_found'); end if;
  insert into portal.documents (id, organization_id, project_id, folder, display_name, r2_key,
                                size_bytes, content_type, read_only, uploaded_by_admin, created_at)
  values (doc_id, org, (select id from portal.projects where organization_id = org and phase <> 'closed' limit 1),
          fld, p ->> 'displayName', p ->> 'r2Key', (p ->> 'sizeBytes')::bigint, p ->> 'contentType',
          fld = 'signed', admin_id, portal.p_now(p));
  return jsonb_build_object('documentId', doc_id);
end;
$$;

-- The API calls this once the file is in R2 and its size and type were checked.
-- Marks it ready, ticks the document request item, logs the upload.
create function portal.finish_upload(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  d portal.documents;
begin
  select * into d from portal.documents where id = (p ->> 'documentId')::uuid and status = 'pending' for update;
  if not found then perform portal.err('not_found'); end if;
  update portal.documents set status = 'ready', ready_at = portal.p_now(p) where id = d.id;
  if d.upload_item_id is not null then
    update portal.upload_request_items
       set status = 'received', received_at = coalesce(received_at, portal.p_now(p)), document_id = d.id
     where id = d.upload_item_id;
    perform portal.sync_upload_step((select step_id from portal.upload_request_items where id = d.upload_item_id),
                                    d.uploaded_by_admin);
  end if;
  insert into portal.activity_log (organization_id, actor_admin_id, actor_person_id, event, target_type, target_id, details)
  values (d.organization_id, d.uploaded_by_admin, d.uploaded_by_person, 'file_uploaded', 'document', d.id,
          jsonb_build_object('folder', d.folder, 'sizeBytes', d.size_bytes));
  return jsonb_build_object('ok', true);
end;
$$;

-- Files a client may see: own organization, ready only.
create function portal.client_list_documents(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'folder', d.folder, 'name', d.display_name, 'size', d.size_bytes,
           'contentType', d.content_type, 'readOnly', d.read_only, 'addedAt', d.ready_at)
         order by d.ready_at desc), '[]'::jsonb)
    from portal.documents d
    join portal.people pe on pe.organization_id = d.organization_id
   where pe.id = (p ->> 'personId')::uuid and pe.active and d.status = 'ready';
$$;

create function portal.admin_list_documents(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'folder', d.folder, 'name', d.display_name, 'size', d.size_bytes,
           'contentType', d.content_type, 'readOnly', d.read_only, 'addedAt', d.ready_at)
         order by d.ready_at desc), '[]'::jsonb)
    from portal.documents d
   where d.organization_id = (p ->> 'organizationId')::uuid and d.status = 'ready'
     and exists (select 1 from portal.admins a where a.id = (p ->> 'adminId')::uuid and a.active);
$$;

-- Membership check + log in one step. Returns the R2 key only after both pass.
create function portal.authorize_download(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := nullif(p ->> 'personId', '')::uuid;
  admin_id uuid := nullif(p ->> 'adminId', '')::uuid;
  d portal.documents;
begin
  select * into d from portal.documents where id = (p ->> 'documentId')::uuid and status = 'ready';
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

-- Download log for the owner (and the assistant, read only).
create function portal.admin_download_log(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(row_to_json(x) order by x.at desc), '[]'::jsonb) from (
    select dl.created_at as at, d.display_name as name, d.folder,
           coalesce(pe.display_name, ad.email) as "by"
      from portal.document_downloads dl
      join portal.documents d on d.id = dl.document_id
      left join portal.people pe on pe.id = dl.person_id
      left join portal.admins ad on ad.id = dl.admin_id
     where dl.organization_id = (p ->> 'organizationId')::uuid
       and exists (select 1 from portal.admins a where a.id = (p ->> 'adminId')::uuid and a.active)
     order by dl.created_at desc limit 200) x;
$$;

-- Owner removes a file (not a read-only one a client uploaded as a signed copy; those need status change by SQL).
create function portal.admin_remove_document(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.documents;
begin
  if not exists (select 1 from portal.admins where id = admin_id and active) then perform portal.err('forbidden'); end if;
  update portal.documents set status = 'removed' where id = (p ->> 'documentId')::uuid and status = 'ready' returning * into d;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(d.organization_id, admin_id, 'file_removed', 'document', d.id, jsonb_build_object('folder', d.folder));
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
