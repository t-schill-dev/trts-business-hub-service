-- Phase 4 follow-up: an "active" flag on the client, a manual Close project, and email search.
--  - organizations.active (yes/no): false while a client is archived. The API checks it on every
--    request, so an archived client's people lose portal access immediately. Restore sets it back.
--  - admin_close_project: the owner closes a project by hand. The file expiry clock (6 months) starts
--    from that moment (migration 0031 sets closed_at).
--  - The contacts list returns each client's emails and its active flag, so Past clients can be
--    searched by name, company or email and restored.
-- DRAFT until the owner approves. Adds a column and functions; no existing row is changed except
-- active = false for clients that are already archived.

alter table portal.organizations add column active boolean not null default true;
update portal.organizations set active = false where archived_at is not null;

create or replace function portal.admin_set_client_archived(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  archive boolean := (p ->> 'archived')::boolean;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  update portal.organizations
     set archived_at = case when archive then now() else null end,
         active = not archive,
         lifecycle = case
           when lifecycle = 'lead' then lifecycle
           when archive then 'past_client'
           else 'client' end
   where id = org_id;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(org_id, (p ->> 'adminId')::uuid,
    case when archive then 'client_archived' else 'client_restored' end, 'organization', org_id);
  return jsonb_build_object('ok', true);
end;
$$;

create function portal.admin_close_project(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  pr portal.projects;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if pr.phase = 'closed' then perform portal.err('already_closed'); end if;
  update portal.projects set phase = 'closed' where id = pr.id;
  perform portal.log_activity(pr.organization_id, (p ->> 'adminId')::uuid, 'project_closed', 'project', pr.id,
    jsonb_build_object('name', pr.name));
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function portal.crm_list_contacts(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'organizationId', o.id, 'name', o.name, 'lifecycle', o.lifecycle, 'tags', to_jsonb(o.tags),
    'source', o.source, 'origin', o.origin, 'contactName', coalesce(c.name, pp.name),
    'stage', d.stage, 'followUpOn', d.follow_up_on,
    'active', o.active,
    'emails', coalesce((
      select jsonb_agg(distinct e.email order by e.email) from (
        select x.email from portal.people x where x.organization_id = o.id
        union
        select y.email from portal.crm_contacts y where y.organization_id = o.id and y.email is not null
      ) e), '[]'::jsonb),
    'lastActivityAt', greatest(o.updated_at,
      (select max(t.created_at) from portal.crm_timeline t where t.organization_id = o.id),
      (select max(a.created_at) from portal.activity_log a where a.organization_id = o.id)))
    order by o.name), '[]'::jsonb)
  from portal.organizations o
  left join lateral (
    select x.name from portal.crm_contacts x where x.organization_id = o.id
    order by x.is_main desc, x.created_at limit 1
  ) c on true
  left join lateral (
    select coalesce(nullif(x.display_name, ''), x.email) as name from portal.people x
     where x.organization_id = o.id and x.active
     order by x.created_at limit 1
  ) pp on true
  left join lateral (
    select y.stage, y.follow_up_on from portal.crm_deals y where y.organization_id = o.id
    order by (y.stage = 'lost'), y.created_at desc limit 1
  ) d on true;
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
