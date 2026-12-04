-- A client can remove their own files. DRAFT until the owner approves; do not apply before then.
--  - client_remove_document: a person of the organization removes a ready file in the "From you"
--    folder (never a signed or owner file). The record is marked removed and the API deletes the
--    stored object right away. If the file was the answer to an upload request, that request goes
--    back to "still needed" and its step reopens.
--  - admin_remove_document now returns the storage key too, so the owner's Remove deletes the
--    stored object as well (before, only the record was marked removed).
-- Adds one function and replaces one; no existing row is changed.

create function portal.client_remove_document(p jsonb) returns jsonb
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

create or replace function portal.admin_remove_document(p jsonb) returns jsonb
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
  return jsonb_build_object('ok', true, 'r2Key', d.r2_key);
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
