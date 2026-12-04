-- Actions: things the owner asks a client to do (send documents, pay an invoice, anything else),
-- sent from the admin portal and listed on the client's Actions page. DRAFT until the owner approves;
-- do not apply before then. Adds one table and six functions; no existing row is changed.
--  - A client can mark a documents or other action Done. An invoice action is closed by the owner only.
--  - The owner can also reopen or cancel an action. Every change is written to the activity log.

create table portal.actions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  project_id uuid references portal.projects (id),
  kind text not null check (kind in ('documents', 'invoice', 'other')),
  title text not null check (length(trim(title)) > 0 and length(title) <= 200),
  note text not null default '' check (length(note) <= 2000),
  link_url text check (link_url is null or (length(link_url) <= 500 and link_url ~ '^https://')),
  due_on date,
  status text not null default 'open' check (status in ('open', 'done', 'cancelled')),
  created_by_admin uuid not null references portal.admins (id),
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  closed_by_person uuid references portal.people (id),
  closed_by_admin uuid references portal.admins (id),
  constraint actions_closed_once check ((status = 'open') = (closed_at is null))
);
create index actions_org_idx on portal.actions (organization_id, status, created_at);
alter table portal.actions enable row level security;

create function portal.action_json(a portal.actions) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', a.id, 'kind', a.kind, 'title', a.title, 'note', a.note, 'linkUrl', a.link_url,
    'dueOn', a.due_on, 'status', a.status, 'createdAt', a.created_at, 'closedAt', a.closed_at,
    'closedBy', case when a.closed_by_person is not null then 'client' when a.closed_by_admin is not null then 'owner' end);
$$;

create function portal.admin_create_action(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  a portal.actions;
begin
  if not exists (select 1 from portal.admins where id = admin_id and active) then perform portal.err('forbidden'); end if;
  if not exists (select 1 from portal.organizations where id = org) then perform portal.err('not_found'); end if;
  insert into portal.actions (organization_id, project_id, kind, title, note, link_url, due_on, created_by_admin, created_at)
  values (org,
          (select id from portal.projects where organization_id = org and phase <> 'closed' order by created_at desc limit 1),
          p ->> 'kind', p ->> 'title', coalesce(p ->> 'note', ''), nullif(p ->> 'linkUrl', ''), nullif(p ->> 'dueOn', '')::date,
          admin_id, portal.p_now(p))
  returning * into a;
  perform portal.log_activity(org, admin_id, 'action_sent', 'action', a.id, jsonb_build_object('kind', a.kind, 'title', a.title));
  return portal.action_json(a);
end;
$$;

create function portal.admin_list_actions(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(portal.action_json(a) order by (a.status <> 'open'), a.created_at desc), '[]'::jsonb)
    from portal.actions a
   where a.organization_id = (p ->> 'organizationId')::uuid
     and exists (select 1 from portal.admins x where x.id = (p ->> 'adminId')::uuid and x.active);
$$;

create function portal.admin_set_action_status(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  a portal.actions;
  new_status text := p ->> 'status';
begin
  if not exists (select 1 from portal.admins where id = admin_id and active) then perform portal.err('forbidden'); end if;
  if new_status not in ('open', 'done', 'cancelled') then perform portal.err('invalid_input'); end if;
  update portal.actions
     set status = new_status,
         closed_at = case when new_status = 'open' then null else portal.p_now(p) end,
         closed_by_person = null,
         closed_by_admin = case when new_status = 'open' then null else admin_id end
   where id = (p ->> 'actionId')::uuid
   returning * into a;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(a.organization_id, admin_id, 'action_' || new_status, 'action', a.id, jsonb_build_object('title', a.title));
  return portal.action_json(a);
end;
$$;

create function portal.client_list_actions(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(portal.action_json(a) order by (a.status <> 'open'), a.created_at desc), '[]'::jsonb)
    from portal.actions a
    join portal.people pe on pe.organization_id = a.organization_id
   where pe.id = (p ->> 'personId')::uuid and pe.active and a.status <> 'cancelled';
$$;

create function portal.client_complete_action(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  a portal.actions;
begin
  select x.* into a
    from portal.actions x
    join portal.people pe on pe.organization_id = x.organization_id
   where x.id = (p ->> 'actionId')::uuid and pe.id = person and pe.active
     and x.status = 'open' and x.kind <> 'invoice'
   for update of x;
  if not found then perform portal.err('not_found'); end if;
  update portal.actions set status = 'done', closed_at = portal.p_now(p), closed_by_person = person
   where id = a.id returning * into a;
  insert into portal.activity_log (organization_id, actor_person_id, event, target_type, target_id, details)
  values (a.organization_id, person, 'action_done_by_client', 'action', a.id, jsonb_build_object('title', a.title));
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
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on all tables in schema portal from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on all tables in schema portal to service_role;
  end if;
end
$$;
