-- Phase 4: the proposal and the signed agreement can be uploaded as such. DRAFT until the owner approves.
--  - proposal: the file goes to "From owner", the client sees it on Getting started, and the
--    client's open deal is marked "Proposal sent" and moved to the Proposal sent stage.
--  - signed_agreement: the file goes to "Signed documents" and the Services Agreement step is
--    marked done. The deal is NOT moved to Won; that stays one click for the owner.

alter table portal.documents
  add column purpose text check (purpose in ('proposal', 'signed_agreement')),
  add constraint documents_purpose_folder check (
    purpose is null
    or (purpose = 'proposal' and folder = 'from_owner')
    or (purpose = 'signed_agreement' and folder = 'signed'));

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
  values (doc_id, org, (select id from portal.projects where organization_id = org and phase <> 'closed' limit 1),
          fld, purpose, p ->> 'displayName', p ->> 'r2Key', (p ->> 'sizeBytes')::bigint, p ->> 'contentType',
          fld = 'signed', admin_id, portal.p_now(p));
  return jsonb_build_object('documentId', doc_id);
end;
$$;

create or replace function portal.finish_upload(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  d portal.documents;
  deal portal.crm_deals;
  agreement portal.steps;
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
          jsonb_build_object('folder', d.folder, 'sizeBytes', d.size_bytes, 'purpose', d.purpose));

  if d.purpose = 'proposal' then
    select * into deal from portal.crm_deals
     where organization_id = d.organization_id and stage in ('in_conversation', 'proposal_sent')
     order by created_at desc limit 1;
    if found then
      if deal.proposal_sent_at is null then
        perform portal.crm_mark_proposal_sent(jsonb_build_object(
          'adminId', d.uploaded_by_admin, 'dealId', deal.id, 'sent', true, 'now', p ->> 'now'));
      end if;
      if deal.stage = 'in_conversation' then
        perform portal.crm_move_stage(jsonb_build_object(
          'adminId', d.uploaded_by_admin, 'dealId', deal.id, 'stage', 'proposal_sent', 'now', p ->> 'now'));
      end if;
    end if;
  elsif d.purpose = 'signed_agreement' then
    select s.* into agreement from portal.steps s
      join portal.projects pr on pr.id = s.project_id
     where pr.organization_id = d.organization_id and s.link_slot = 'agreement' and s.status = 'open'
     limit 1 for update of s;
    if found then
      update portal.steps
         set status = 'done', completed_by = null, completed_by_admin = d.uploaded_by_admin,
             completed_at = portal.p_now(p)
       where id = agreement.id;
      perform portal.log_activity(d.organization_id, d.uploaded_by_admin, 'step_done', 'step', agreement.id,
        jsonb_build_object('title', agreement.title, 'reason', 'signed_agreement_uploaded'));
    end if;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- The proposal the client can open (the newest one), or null.
create function portal.client_proposal(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select (select jsonb_build_object('id', d.id, 'name', d.display_name, 'addedAt', d.ready_at)
            from portal.documents d
            join portal.people pe on pe.organization_id = d.organization_id
           where pe.id = (p ->> 'personId')::uuid and pe.active
             and d.purpose = 'proposal' and d.status = 'ready'
           order by d.ready_at desc limit 1);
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
