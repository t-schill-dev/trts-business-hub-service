-- Actions from onboarding steps: a button on a step sends it to the client as an action. DRAFT until the
-- owner approves; do not apply before then. Adds one column and one function and replaces four functions from
-- 0043; no existing row is changed.
--  - actions.step_id: the onboarding step an action was sent from (null for any other action).
--  - admin_send_step_action: builds the action from the step (title, link, kind), once per open step.
--  - The lists report a step action as done once its step is done or skipped, however the step was closed
--    (button, signing webhook or the client's own step).
--  - A client can mark a step action done only for a documents action; other step actions close with the step.

alter table portal.actions add column step_id uuid references portal.steps (id);
create index actions_step_idx on portal.actions (step_id) where step_id is not null;

create or replace function portal.action_json(a portal.actions) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', a.id, 'kind', a.kind, 'title', a.title, 'note', a.note, 'linkUrl', a.link_url,
    'dueOn', a.due_on, 'createdAt', a.created_at, 'stepId', a.step_id,
    'status', case
      when a.status = 'open' and a.step_id is not null
           and exists (select 1 from portal.steps s where s.id = a.step_id and s.status in ('done', 'skipped')) then 'done'
      else a.status end,
    'closedAt', case
      when a.status = 'open' and a.step_id is not null
           and exists (select 1 from portal.steps s where s.id = a.step_id and s.status in ('done', 'skipped'))
        then (select coalesce(s.completed_at, s.updated_at) from portal.steps s where s.id = a.step_id)
      else a.closed_at end,
    'closedBy', case
      when a.closed_by_person is not null then 'client'
      when a.closed_by_admin is not null then 'owner'
      when a.status = 'open' and a.step_id is not null
           and exists (select 1 from portal.steps s where s.id = a.step_id and s.status in ('done', 'skipped')) then 'owner' end);
$$;

create function portal.admin_send_step_action(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  s portal.steps;
  org uuid;
  a portal.actions;
  k text;
begin
  if not exists (select 1 from portal.admins where id = admin_id and active) then perform portal.err('forbidden'); end if;
  select st.* into s from portal.steps st where st.id = (p ->> 'stepId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  select pr.organization_id into org from portal.projects pr where pr.id = s.project_id;
  if s.status <> 'open' or s.type = 'info' then perform portal.err('wrong_step_type'); end if;
  if s.type = 'external_link' and s.link is null then perform portal.err('link_missing'); end if;
  -- one open action per step
  select x.* into a from portal.actions x where x.step_id = s.id and x.status = 'open' limit 1;
  if found then return portal.action_json(a); end if;
  k := case when s.link_slot = 'deposit_invoice' then 'invoice' when s.type = 'upload_request' then 'documents' else 'other' end;
  insert into portal.actions (organization_id, project_id, kind, title, note, link_url, step_id, created_by_admin, created_at)
  values (org, s.project_id, k, s.title, s.body, s.link, s.id, admin_id, portal.p_now(p))
  returning * into a;
  perform portal.log_activity(org, admin_id, 'action_sent', 'action', a.id, jsonb_build_object('kind', a.kind, 'title', a.title, 'step', s.id));
  return portal.action_json(a);
end;
$$;

create or replace function portal.admin_list_actions(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(portal.action_json(a) order by (portal.action_json(a) ->> 'status') <> 'open', a.created_at desc), '[]'::jsonb)
    from portal.actions a
   where a.organization_id = (p ->> 'organizationId')::uuid
     and exists (select 1 from portal.admins x where x.id = (p ->> 'adminId')::uuid and x.active);
$$;

create or replace function portal.client_list_actions(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(portal.action_json(a) order by (portal.action_json(a) ->> 'status') <> 'open', a.created_at desc), '[]'::jsonb)
    from portal.actions a
    join portal.people pe on pe.organization_id = a.organization_id
   where pe.id = (p ->> 'personId')::uuid and pe.active and a.status <> 'cancelled';
$$;

create or replace function portal.client_complete_action(p jsonb) returns jsonb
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
     and (x.step_id is null or x.kind = 'documents')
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
