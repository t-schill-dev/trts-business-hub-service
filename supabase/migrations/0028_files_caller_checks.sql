-- Phase 4: caller checks for finishing an upload. DRAFT until the owner approves.
-- 0027's finish_upload did not check who is finishing. These make sure only the
-- person or owner who started an upload can finish or cancel it, and let the API
-- read the pending file's key, size and name to check what really arrived.

create function portal.pending_upload(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  d portal.documents;
  person uuid := nullif(p ->> 'personId', '')::uuid;
  admin_id uuid := nullif(p ->> 'adminId', '')::uuid;
begin
  select * into d from portal.documents where id = (p ->> 'documentId')::uuid and status = 'pending';
  if not found then perform portal.err('not_found'); end if;
  if not ((person is not null and d.uploaded_by_person = person)
       or (admin_id is not null and d.uploaded_by_admin = admin_id)) then
    perform portal.err('not_found');
  end if;
  return jsonb_build_object('r2Key', d.r2_key, 'name', d.display_name, 'size', d.size_bytes,
                            'contentType', d.content_type);
end;
$$;

create or replace function portal.finish_upload(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  d portal.documents;
begin
  perform portal.pending_upload(p);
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

-- The file that arrived was the wrong size or type: drop the record.
create function portal.discard_upload(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.pending_upload(p);
  update portal.documents set status = 'removed' where id = (p ->> 'documentId')::uuid and status = 'pending';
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
