-- Phase 3: steps and onboarding. The client side of the steps (Home, Getting
-- started, "I've reviewed this"), the owner's step controls, the signing
-- provider counter, itemized document requests and the move to the Project
-- phase. Plan: phase-3-plan-2026-11-17.md; architecture doc section 15.
--
-- Same pattern as 0003: every read and write is a portal.* function with one
-- jsonb argument, called by the API with the service key. Client functions
-- take the person id from the API's session check (never from the browser)
-- and check that the person is active and that the step belongs to their own
-- organization's project before reading or writing anything.

-- ------------------------------------------------------------------- steps
-- Steps the owner marks done are not done by a client person.
alter table portal.steps add column completed_by_admin uuid references portal.admins (id);
-- Agreement step only: which signing tool, and when the owner saved the link.
alter table portal.steps add column signing_provider text
  check (signing_provider in ('pandadoc', 'documenso'));
alter table portal.steps add column link_sent_at timestamptz;
-- A client opened the external link from the portal (first time only):
-- the step then reads "Waiting on Saige" until the owner marks it done.
alter table portal.steps add column client_opened_at timestamptz;
-- A step that can start only after another one is done (kickoff after deposit).
alter table portal.steps add column unlocks_after_step_id uuid references portal.steps (id);

-- Info steps (welcome, proposal) have nothing to do: they count as done.
update portal.steps
   set status = 'done', completed_at = coalesce(completed_at, created_at)
 where type = 'info' and status = 'open';

-- Phase 2 never changed a step's status, so no step has a completer yet.
alter table portal.steps add constraint steps_completer check (
  case
    when status = 'done' and type <> 'info' then num_nonnulls(completed_by, completed_by_admin) = 1
    when status = 'done' then num_nonnulls(completed_by, completed_by_admin) <= 1
    else completed_by is null and completed_by_admin is null
  end);
alter table portal.steps add constraint steps_provider_only_agreement
  check (signing_provider is null or link_slot = 'agreement');
alter table portal.steps add constraint steps_not_own_lock
  check (unlocks_after_step_id is distinct from id);
create index steps_link_sent_idx on portal.steps (link_sent_at) where link_slot = 'agreement';

-- Agreement links saved in Phase 2 were PandaDoc (the only tool then).
update portal.steps
   set signing_provider = 'pandadoc', link_sent_at = coalesce(link_sent_at, created_at)
 where link_slot = 'agreement' and link is not null and signing_provider is null;

-- Book your kickoff waits for the deposit (existing projects).
update portal.steps k
   set unlocks_after_step_id = d.id
  from portal.steps d
 where k.link_slot = 'kickoff' and d.link_slot = 'deposit_invoice'
   and d.project_id = k.project_id and k.unlocks_after_step_id is null;

-- Wording that fits Phase 3: the proposal PDF arrives with file storage
-- (Phase 4), and the agreement can be in PandaDoc or Documenso.
update portal.step_template_items
   set body = 'The proposal you approved. It will appear here to view or download once Saige adds it.'
 where body = 'The proposal you approved, to view or download at any time.';
update portal.steps
   set body = 'The proposal you approved. It will appear here to view or download once Saige adds it.'
 where body = 'The proposal you approved, to view or download at any time.';
update portal.step_template_items
   set body = 'This happens outside the portal, in the signing tool. Once it is signed, the signed copy appears under Signed documents.'
 where body = 'This happens outside the portal, in PandaDoc. Once it is signed, the signed copy appears under Signed documents.';
update portal.steps
   set body = 'This happens outside the portal, in the signing tool. Once it is signed, the signed copy appears under Signed documents.'
 where body = 'This happens outside the portal, in PandaDoc. Once it is signed, the signed copy appears under Signed documents.';

-- ------------------------------------------------- document request items
create table portal.upload_request_items (
  id uuid primary key default gen_random_uuid(),
  step_id uuid not null references portal.steps (id) on delete cascade,
  label text not null check (length(trim(label)) > 0 and length(label) <= 200),
  sort_order integer not null,
  status text not null default 'still_needed' check (status in ('still_needed', 'received')),
  received_at timestamptz,
  -- the uploaded file, once Phase 4 adds file storage
  document_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint upload_items_received check ((status = 'received') = (received_at is not null))
);
create index upload_request_items_step_idx on portal.upload_request_items (step_id, sort_order);
create trigger upload_request_items_touch before update on portal.upload_request_items
  for each row execute function portal.touch_updated_at();
-- Default is deny (the API's service role is the only reader).
alter table portal.upload_request_items enable row level security;

-- ===================================================================== helpers

create function portal.log_person_activity(
  org uuid, person_id uuid, event text, target_type text, target_id uuid, details jsonb default '{}'::jsonb
) returns void
language sql
set search_path = ''
as $$
  insert into portal.activity_log (organization_id, actor_person_id, event, target_type, target_id, details)
  values (org, person_id, event, target_type, target_id, coalesce(details, '{}'::jsonb));
$$;

-- Is this step waiting for another step that is not finished yet?
create function portal.step_locked(s portal.steps) returns boolean
language sql
stable
set search_path = ''
as $$
  select s.unlocks_after_step_id is not null and exists (
    select 1 from portal.steps b
     where b.id = s.unlocks_after_step_id and b.status = 'open');
$$;

-- Where a step stands, as one key the screens turn into words:
-- not_started, waiting_on_owner ("Waiting on Saige"), in_progress (some
-- documents received), locked ("Can start after ..."), done, skipped.
create function portal.step_state(s portal.steps) returns text
language sql
stable
set search_path = ''
as $$
  select case
    when s.status = 'done' then 'done'
    when s.status = 'skipped' then 'skipped'
    when portal.step_locked(s) then 'locked'
    when s.for_whom = 'owner' then 'waiting_on_owner'
    -- the owner still has to add the link, or list the documents needed
    when s.type = 'external_link' and s.link is null then 'waiting_on_owner'
    when s.type = 'upload_request' and not exists (
      select 1 from portal.upload_request_items i where i.step_id = s.id) then 'waiting_on_owner'
    when s.type = 'external_link' and s.client_opened_at is not null then 'waiting_on_owner'
    when s.type = 'upload_request' and exists (
      select 1 from portal.upload_request_items i where i.step_id = s.id and i.status = 'received')
      then 'in_progress'
    else 'not_started'
  end;
$$;

create function portal.upload_items_json(step_id uuid) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', i.id, 'label', i.label, 'status', i.status, 'receivedAt', i.received_at)
    order by i.sort_order), '[]'::jsonb)
  from portal.upload_request_items i where i.step_id = upload_items_json.step_id;
$$;

-- The admin view of a step (client page). Replaces the Phase 2 version.
create or replace function portal.step_json(s portal.steps) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', s.id, 'type', s.type, 'forWhom', s.for_whom, 'title', s.title, 'body', s.body,
    'link', s.link, 'linkSlot', s.link_slot, 'sortOrder', s.sort_order, 'dueAt', s.due_at,
    'status', s.status, 'state', portal.step_state(s),
    'completedAt', s.completed_at,
    'completedByName', (select nullif(x.display_name, '') from portal.people x where x.id = s.completed_by),
    'completedByOwner', s.completed_by_admin is not null,
    'signingProvider', s.signing_provider, 'linkSentAt', s.link_sent_at,
    'clientOpenedAt', s.client_opened_at, 'unlocksAfterStepId', s.unlocks_after_step_id,
    'items', case when s.type = 'upload_request' then portal.upload_items_json(s.id) else '[]'::jsonb end);
$$;

-- Insert a list of steps (from the wizard) into a project, in the given order.
-- Replaces the Phase 2 version: info steps start done, the agreement link
-- records its signing tool, and the kickoff waits for the deposit.
create or replace function portal.insert_steps(project uuid, items jsonb) returns void
language plpgsql
set search_path = ''
as $$
declare
  item jsonb;
  n integer := 0;
  v_link text;
  v_type text;
  v_slot text;
begin
  if jsonb_typeof(items) is distinct from 'array' then
    perform portal.err('invalid_steps');
  end if;
  for item in select value from jsonb_array_elements(items) loop
    n := n + 1;
    v_type := item ->> 'type';
    v_slot := item ->> 'linkSlot';
    v_link := nullif(trim(coalesce(item ->> 'link', '')), '');
    insert into portal.steps (project_id, type, for_whom, title, body, link, link_slot, sort_order,
                              status, completed_at, signing_provider, link_sent_at)
    values (
      project, v_type, coalesce(item ->> 'forWhom', 'client_team'), item ->> 'title',
      coalesce(item ->> 'body', ''), v_link, v_slot, n,
      case when v_type = 'info' then 'done' else 'open' end,
      case when v_type = 'info' then now() end,
      case when v_slot = 'agreement' and v_link is not null
           then coalesce(item ->> 'signingProvider', 'pandadoc') end,
      case when v_slot = 'agreement' and v_link is not null then now() end
    );
  end loop;

  update portal.steps k
     set unlocks_after_step_id = (
       select d.id from portal.steps d
        where d.project_id = project and d.link_slot = 'deposit_invoice'
        order by d.sort_order limit 1)
   where k.project_id = project and k.link_slot = 'kickoff';
end;
$$;

-- The person's current project (the oldest one that is not closed).
create function portal.person_project(person_id uuid) returns portal.projects
language sql
stable
set search_path = ''
as $$
  select pr.*
    from portal.people x
    join portal.organizations o on o.id = x.organization_id and o.status = 'active'
    join portal.projects pr on pr.organization_id = x.organization_id and pr.phase <> 'closed'
   where x.id = person_id and x.active and x.invited_at is not null
   order by pr.created_at
   limit 1;
$$;

-- An upload request with every listed item received is done; one with an
-- item still needed is open again.
create function portal.sync_upload_step(step_id uuid, admin_id uuid) returns void
language plpgsql
set search_path = ''
as $$
declare
  s portal.steps;
  total integer;
  received integer;
  org uuid;
begin
  select * into s from portal.steps where id = step_id;
  select count(*), count(*) filter (where status = 'received') into total, received
    from portal.upload_request_items where upload_request_items.step_id = s.id;
  select organization_id into org from portal.projects where id = s.project_id;
  if s.status = 'open' and total > 0 and received = total then
    update portal.steps set status = 'done', completed_by = null, completed_by_admin = admin_id,
           completed_at = now() where id = s.id;
    perform portal.log_activity(org, admin_id, 'step_done', 'step', s.id,
      jsonb_build_object('title', s.title, 'reason', 'all_items_received'));
  elsif s.status = 'done' and received < total then
    update portal.steps set status = 'open', completed_by = null, completed_by_admin = null,
           completed_at = null where id = s.id;
    perform portal.log_activity(org, admin_id, 'step_reopened', 'step', s.id,
      jsonb_build_object('title', s.title, 'reason', 'item_still_needed'));
  end if;
end;
$$;

-- A step of a project the admin may change, locked for the change. Refuses
-- closed projects and closed clients.
create function portal.admin_step_for_update(step_id uuid) returns portal.steps
language plpgsql
set search_path = ''
as $$
declare
  s portal.steps;
begin
  select st.* into s
    from portal.steps st
    join portal.projects pr on pr.id = st.project_id and pr.phase <> 'closed'
    join portal.organizations o on o.id = pr.organization_id and o.status <> 'closed'
   where st.id = step_id
   for update of st;
  if not found then perform portal.err('not_found'); end if;
  return s;
end;
$$;

-- ============================================================ client functions
-- p.personId comes from the API's session check. Nothing here trusts an
-- organization or project id sent by the browser.

-- Steps the client sees (never the owner's own steps), with where each stands.
create function portal.client_step_rows(pr portal.projects, person_id uuid)
returns table (step portal.steps, state text, for_you boolean)
language sql
stable
set search_path = ''
as $$
  select s, portal.step_state(s),
         s.for_whom = 'client_team' or (s.for_whom = 'approver' and pr.approver_person_id = person_id)
    from portal.steps s
   where s.project_id = pr.id and s.for_whom <> 'owner'
   order by s.sort_order;
$$;

-- Home: phase, next step, who has the ball.
create function portal.client_overview(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  person_id uuid := (p ->> 'personId')::uuid;
  pr portal.projects;
  org_name text;
  next_step jsonb;
begin
  select * into pr from portal.person_project(person_id);
  if pr.id is null then
    return jsonb_build_object('project', null);
  end if;
  select o.name into org_name from portal.organizations o where o.id = pr.organization_id;

  select jsonb_build_object('id', (r.step).id, 'title', (r.step).title, 'body', (r.step).body,
                            'type', (r.step).type, 'link', (r.step).link, 'linkSlot', (r.step).link_slot,
                            'state', r.state,
                            'signingProvider', (r.step).signing_provider)
    into next_step
    from portal.client_step_rows(pr, person_id) r
   where r.for_you and r.state in ('not_started', 'in_progress')
   order by (r.step).sort_order
   limit 1;

  return jsonb_build_object(
    'project', jsonb_build_object(
      'name', pr.name, 'phase', pr.phase, 'organizationName', org_name,
      'isApprover', pr.approver_person_id = person_id),
    'nextStep', next_step,
    'stepsDone', (select count(*) from portal.client_step_rows(pr, person_id) r
                   where r.state in ('done', 'skipped')),
    'stepsTotal', (select count(*) from portal.client_step_rows(pr, person_id)),
    'waitingOnYou', coalesce((select jsonb_agg(jsonb_build_object('id', (r.step).id, 'title', (r.step).title)
                                               order by (r.step).sort_order)
                                from portal.client_step_rows(pr, person_id) r
                               where r.for_you and r.state in ('not_started', 'in_progress')), '[]'::jsonb),
    'waitingOnOwner', coalesce((select jsonb_agg(jsonb_build_object('id', (r.step).id, 'title', (r.step).title)
                                                 order by (r.step).sort_order)
                                  from portal.client_step_rows(pr, person_id) r
                                 where r.state = 'waiting_on_owner'), '[]'::jsonb));
end;
$$;

-- Getting started: every client step in order, with status and request items.
create function portal.client_steps(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  person_id uuid := (p ->> 'personId')::uuid;
  pr portal.projects;
begin
  select * into pr from portal.person_project(person_id);
  if pr.id is null then
    return jsonb_build_object('phase', null, 'steps', '[]'::jsonb);
  end if;
  return jsonb_build_object(
    'phase', pr.phase,
    'steps', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', (r.step).id, 'type', (r.step).type, 'title', (r.step).title, 'body', (r.step).body,
          'link', (r.step).link, 'linkSlot', (r.step).link_slot, 'state', r.state, 'forYou', r.for_you,
          'signingProvider', (r.step).signing_provider,
          'completedAt', (r.step).completed_at,
          'completedByName', (select nullif(x.display_name, '') from portal.people x
                               where x.id = (r.step).completed_by),
          'lockedByTitle', case when r.state = 'locked' then
              (select b.title from portal.steps b where b.id = (r.step).unlocks_after_step_id) end,
          'lockedBySlot', case when r.state = 'locked' then
              (select b.link_slot from portal.steps b where b.id = (r.step).unlocks_after_step_id) end,
          'items', case when (r.step).type = 'upload_request'
                        then portal.upload_items_json((r.step).id) else '[]'::jsonb end)
        order by (r.step).sort_order)
      from portal.client_step_rows(pr, person_id) r), '[]'::jsonb));
end;
$$;

-- The person's own, open step of the given type, locked for the change.
create function portal.client_step_for_update(person_id uuid, step_id uuid) returns portal.steps
language plpgsql
set search_path = ''
as $$
declare
  pr portal.projects;
  s portal.steps;
begin
  select * into pr from portal.person_project(person_id);
  if pr.id is null then perform portal.err('not_found'); end if;
  select * into s from portal.steps
   where id = step_id and project_id = pr.id and for_whom <> 'owner'
   for update;
  if not found then perform portal.err('not_found'); end if;
  if not (s.for_whom = 'client_team' or pr.approver_person_id = person_id) then
    perform portal.err('not_yours');
  end if;
  return s;
end;
$$;

-- "I've reviewed this": saves who and when. Only acknowledge steps that are open.
create function portal.client_acknowledge_step(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person_id uuid := (p ->> 'personId')::uuid;
  s portal.steps;
  org uuid;
begin
  s := portal.client_step_for_update(person_id, (p ->> 'stepId')::uuid);
  if s.type <> 'acknowledge' then perform portal.err('wrong_step_type'); end if;
  if s.status <> 'open' then perform portal.err('step_not_open'); end if;
  if portal.step_locked(s) then perform portal.err('step_locked'); end if;
  update portal.steps
     set status = 'done', completed_by = person_id, completed_by_admin = null,
         completed_at = portal.p_now(p)
   where id = s.id;
  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_person_activity(org, person_id, 'step_acknowledged', 'step', s.id,
    jsonb_build_object('title', s.title));
  return jsonb_build_object('ok', true);
end;
$$;

-- The client opened an external link from the portal. The first time only,
-- the step moves to "Waiting on Saige". Opening a finished step changes nothing.
create function portal.client_open_step(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person_id uuid := (p ->> 'personId')::uuid;
  s portal.steps;
  org uuid;
begin
  s := portal.client_step_for_update(person_id, (p ->> 'stepId')::uuid);
  if s.type <> 'external_link' or s.link is null then perform portal.err('wrong_step_type'); end if;
  if portal.step_locked(s) then perform portal.err('step_locked'); end if;
  if s.status = 'open' and s.client_opened_at is null then
    update portal.steps set client_opened_at = portal.p_now(p) where id = s.id;
    select organization_id into org from portal.projects where id = s.project_id;
    perform portal.log_person_activity(org, person_id, 'step_link_opened', 'step', s.id,
      jsonb_build_object('title', s.title));
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- ============================================================ admin functions

-- Mark done, skip or reopen a step.
create function portal.admin_set_step_status(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  new_status text := p ->> 'status';
  s portal.steps;
  org uuid;
begin
  if new_status not in ('done', 'skipped', 'open') then perform portal.err('invalid_status'); end if;
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  if s.type = 'info' then perform portal.err('info_step'); end if;
  if s.status = new_status then return jsonb_build_object('ok', true); end if;

  update portal.steps
     set status = new_status,
         completed_by = null,
         completed_by_admin = case when new_status = 'done' then admin_id end,
         completed_at = case when new_status = 'done' then portal.p_now(p) end,
         -- reopening starts the client side again
         client_opened_at = case when new_status = 'open' then null else client_opened_at end
   where id = s.id;
  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_activity(org, admin_id,
    case new_status when 'done' then 'step_done' when 'skipped' then 'step_skipped' else 'step_reopened' end,
    'step', s.id, jsonb_build_object('title', s.title));
  return jsonb_build_object('ok', true);
end;
$$;

-- Save or change a step's link (and, for the agreement, the signing tool).
create function portal.admin_set_step_link(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  v_link text := nullif(trim(coalesce(p ->> 'link', '')), '');
  v_provider text := nullif(p ->> 'signingProvider', '');
  s portal.steps;
  org uuid;
begin
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  if s.type <> 'external_link' then perform portal.err('wrong_step_type'); end if;
  if s.link_slot = 'agreement' then
    if v_link is not null and v_provider is null then perform portal.err('provider_required'); end if;
    if v_link is null then v_provider := null; end if;
  elsif v_provider is not null then
    perform portal.err('provider_only_agreement');
  end if;

  update portal.steps
     set link = v_link,
         signing_provider = v_provider,
         -- a new agreement link (or tool) counts as a new send this month
         link_sent_at = case
           when s.link_slot <> 'agreement' or v_link is null then null
           when v_link is distinct from s.link or v_provider is distinct from s.signing_provider
             then portal.p_now(p)
           else s.link_sent_at end,
         -- a new link means the client has not opened it yet
         client_opened_at = case when v_link is distinct from s.link then null else client_opened_at end
   where id = s.id;
  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_activity(org, admin_id, 'step_link_changed', 'step', s.id,
    jsonb_build_object('title', s.title, 'signingProvider', v_provider, 'hasLink', v_link is not null));
  return jsonb_build_object('ok', true);
end;
$$;

-- Agreements sent this month (US Eastern) per signing tool, across all clients
-- (the free plans count per account, not per client).
create function portal.admin_signing_counter(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with b as (select portal.month_start(portal.p_now(p), 0) as m0, portal.month_start(portal.p_now(p), -1) as m1)
  select jsonb_build_object(
    'monthStart', b.m0,
    'pandadoc', (select count(*) from portal.steps s where s.link_slot = 'agreement'
                  and s.signing_provider = 'pandadoc' and s.link_sent_at >= b.m0 and s.link_sent_at < b.m1),
    'documenso', (select count(*) from portal.steps s where s.link_slot = 'agreement'
                   and s.signing_provider = 'documenso' and s.link_sent_at >= b.m0 and s.link_sent_at < b.m1))
  from b;
$$;

-- Replace the list of documents an upload step asks for. Items keep their id
-- (and Received status) when renamed; items left out are removed.
create function portal.admin_upload_items_save(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  s portal.steps;
  item jsonb;
  n integer := 0;
  keep uuid[] := '{}';
  item_id uuid;
  org uuid;
begin
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  if s.type <> 'upload_request' then perform portal.err('wrong_step_type'); end if;
  if jsonb_typeof(p -> 'items') is distinct from 'array' then perform portal.err('invalid_items'); end if;

  -- move existing items out of the way so the new order can be written
  update portal.upload_request_items set sort_order = -sort_order - 1000 where step_id = s.id;
  for item in select value from jsonb_array_elements(p -> 'items') loop
    n := n + 1;
    item_id := nullif(item ->> 'id', '')::uuid;
    if item_id is not null then
      update portal.upload_request_items set label = trim(item ->> 'label'), sort_order = n
       where id = item_id and step_id = s.id;
      if not found then perform portal.err('not_found'); end if;
    else
      insert into portal.upload_request_items (step_id, label, sort_order)
      values (s.id, trim(item ->> 'label'), n)
      returning id into item_id;
    end if;
    keep := keep || item_id;
  end loop;
  delete from portal.upload_request_items where step_id = s.id and not (id = any (keep));

  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_activity(org, admin_id, 'upload_items_saved', 'step', s.id,
    jsonb_build_object('title', s.title, 'items', n));
  perform portal.sync_upload_step(s.id, admin_id);
  return jsonb_build_object('items', portal.upload_items_json(s.id));
end;
$$;

-- Mark one requested document Received (or back to Still needed).
create function portal.admin_mark_item_received(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  received boolean := coalesce((p ->> 'received')::boolean, true);
  it portal.upload_request_items;
  s portal.steps;
  org uuid;
begin
  select * into it from portal.upload_request_items where id = (p ->> 'itemId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  s := portal.admin_step_for_update(it.step_id);
  update portal.upload_request_items
     set status = case when received then 'received' else 'still_needed' end,
         received_at = case when received then coalesce(received_at, portal.p_now(p)) end
   where id = it.id;
  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_activity(org, admin_id,
    case when received then 'item_received' else 'item_still_needed' end, 'upload_item', it.id,
    jsonb_build_object('label', it.label));
  perform portal.sync_upload_step(s.id, admin_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- Onboarding to Project phase, only when no step is open.
create function portal.admin_move_to_project_phase(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  pr portal.projects;
begin
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if pr.phase <> 'onboarding' then perform portal.err('wrong_phase'); end if;
  if exists (select 1 from portal.steps s where s.project_id = pr.id and s.status = 'open') then
    perform portal.err('steps_open');
  end if;
  update portal.projects set phase = 'project' where id = pr.id;
  perform portal.log_activity(pr.organization_id, (p ->> 'adminId')::uuid, 'phase_changed', 'project', pr.id,
    jsonb_build_object('from', 'onboarding', 'to', 'project'));
  return jsonb_build_object('ok', true);
end;
$$;

-- All clients list. Replaces the Phase 2 version: adds who the client is
-- waiting on and overdue steps, and sorts overdue clients to the top.
create or replace function portal.admin_list_clients(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with b as (
    select portal.month_start(portal.p_now(p), 0) as this_month, portal.p_now(p) as now_at
  ),
  rows as (
    select
      o.id, o.name, o.status, o.people_limit, o.created_at,
      pr.id as project_id, pr.name as project_name, pr.phase,
      (select count(*) from portal.people x where x.organization_id = o.id and x.active) as people_active,
      (select count(*) from portal.people x
         where x.organization_id = o.id and x.active and x.invited_at is null) as not_invited,
      (select max(l.created_at) from portal.sign_in_log l
         where l.organization_id = o.id and l.person_id is not null and l.event = 'signed_in') as last_sign_in,
      (select count(*) from portal.sign_in_log l, b
         where l.organization_id = o.id and l.event in ('code_requested', 'code_refused_cap')
           and l.created_at >= b.this_month) as codes_this_month,
      (select count(*) from portal.sign_in_log l, b
         where l.organization_id = o.id and l.event = 'signed_in'
           and l.created_at >= b.this_month) as sign_ins_this_month,
      (select count(*) from portal.steps s where s.project_id = pr.id and s.status = 'open') as open_steps,
      (select count(*) from portal.steps s, b
         where s.project_id = pr.id and s.status = 'open' and s.due_at < b.now_at) as overdue_steps,
      -- the first open step that is not waiting for another one decides who has the ball
      (select case when portal.step_state(s) = 'waiting_on_owner' then 'owner' else 'client' end
         from portal.steps s
        where s.project_id = pr.id and s.status = 'open' and not portal.step_locked(s)
        order by (portal.step_state(s) = 'waiting_on_owner'), s.sort_order
        limit 1) as waiting_on,
      greatest(
        o.updated_at,
        (select max(a.created_at) from portal.activity_log a where a.organization_id = o.id),
        (select max(l.created_at) from portal.sign_in_log l where l.organization_id = o.id)
      ) as last_activity
    from portal.organizations o
    left join lateral (
      select * from portal.projects x
       where x.organization_id = o.id and x.phase <> 'closed'
       order by x.created_at limit 1
    ) pr on true
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', id, 'name', name, 'status', status, 'peopleLimit', people_limit,
      'peopleActive', people_active, 'notInvited', not_invited,
      'projectId', project_id, 'projectName', project_name, 'phase', phase,
      'lastClientSignIn', last_sign_in, 'codesThisMonth', codes_this_month,
      'signInsThisMonth', sign_ins_this_month, 'openSteps', open_steps,
      'overdueSteps', overdue_steps, 'waitingOn', waiting_on,
      'lastActivityAt', last_activity, 'createdAt', created_at)
    -- closed clients last; overdue steps first; then whoever has gone longest without activity
    order by (status = 'closed'), (overdue_steps = 0), last_activity asc nulls first, name), '[]'::jsonb)
  from rows;
$$;

-- ======================================================================= grants
-- Same as 0003: only the API's service role may run portal functions or read
-- portal tables (including the new ones above).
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
    revoke all on all sequences in schema portal from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on all tables in schema portal to service_role;
    grant usage, select on all sequences in schema portal to service_role;
  end if;
end
$$;
