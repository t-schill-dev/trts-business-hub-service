-- CRM Phase 1: staff roles, leads, contacts, deals and the pipeline.
-- One record for a lead and a client: organizations gets a lifecycle.
-- Leads never get portal access: their people are kept in crm_contacts, which
-- sign-in never reads. Same rules as the rest of the portal: tables are deny by
-- default, only the API (service role) reads and writes, and every write
-- function checks the signed-in staff member's role again in the database.

-- ----------------------------------------------------------------- roles
-- Phase 1 extends admins with a role. Renaming the table to "staff" is a pure
-- rename left for later; the API and screens already say "staff".
alter table portal.admins
  add column role text not null default 'owner' check (role in ('owner', 'assistant'));

create function portal.require_owner(admin uuid) returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if admin is null or not exists (
    select 1 from portal.admins a where a.id = admin and a.active and a.role = 'owner'
  ) then
    raise exception 'portal:not_owner';
  end if;
end;
$$;

-- --------------------------------------------------------- lifecycle on organizations
alter table portal.organizations
  add column lifecycle text not null default 'client'
    check (lifecycle in ('lead', 'client', 'past_client')),
  add column source text check (source is null or length(source) <= 60),
  add column tags text[] not null default '{}';
create index organizations_lifecycle_idx on portal.organizations (lifecycle);

-- The client list shows clients only. Leads live in the CRM screens.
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
      o.id, o.name, o.status, o.people_limit, o.created_at, o.archived_at,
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
    where o.lifecycle <> 'lead'
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', id, 'name', name, 'status', status, 'peopleLimit', people_limit,
      'peopleActive', people_active, 'notInvited', not_invited,
      'projectId', project_id, 'projectName', project_name, 'phase', phase,
      'lastClientSignIn', last_sign_in, 'codesThisMonth', codes_this_month,
      'signInsThisMonth', sign_ins_this_month, 'openSteps', open_steps,
      'overdueSteps', overdue_steps, 'waitingOn', waiting_on,
      'lastActivityAt', last_activity, 'createdAt', created_at,
      'archivedAt', archived_at)
    order by (status = 'closed'), (overdue_steps = 0), last_activity asc nulls first, name), '[]'::jsonb)
  from rows;
$$;


-- ------------------------------------------------------------- contacts
-- People at a lead (or client) organization, for the CRM. These are NOT portal
-- accounts: the sign-in code lookup only reads "people", never this table.
create table portal.crm_contacts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  name text not null check (length(trim(name)) between 1 and 200),
  email text check (email is null or (email = lower(email) and length(email) <= 320)),
  title text check (title is null or length(title) <= 200),
  phone text check (phone is null or length(phone) <= 60),
  is_main boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index crm_contacts_org_idx on portal.crm_contacts (organization_id);
create trigger crm_contacts_touch before update on portal.crm_contacts
  for each row execute function portal.touch_updated_at();

-- ----------------------------------------------------------------- deals
create table portal.crm_deals (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  title text not null check (length(trim(title)) between 1 and 200),
  need text check (need is null or length(need) <= 1000),
  stage text not null default 'to_contact' check (stage in
    ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent',
     'won', 'nurture', 'partner_referral', 'lost')),
  value_estimate numeric(12, 2) check (value_estimate is null or value_estimate >= 0),
  next_step text check (next_step is null or length(next_step) <= 300),
  follow_up_on date,
  won_at timestamptz,
  lost_at timestamptz,
  lost_reason text check (lost_reason is null or length(lost_reason) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index crm_deals_org_idx on portal.crm_deals (organization_id);
create index crm_deals_stage_idx on portal.crm_deals (stage);
create trigger crm_deals_touch before update on portal.crm_deals
  for each row execute function portal.touch_updated_at();

-- Append-only: for time in stage and win rate later.
create table portal.crm_deal_stage_history (
  id bigint generated always as identity primary key,
  deal_id uuid not null references portal.crm_deals (id),
  from_stage text,
  to_stage text not null,
  changed_by uuid references portal.admins (id),
  created_at timestamptz not null default now()
);
create index crm_stage_history_deal_idx on portal.crm_deal_stage_history (deal_id, created_at);
create trigger crm_stage_history_append_only
  before update or delete on portal.crm_deal_stage_history
  for each row execute function portal.refuse_change();

-- Notes, calls and system events on a record. Append-only, like the activity log.
create table portal.crm_timeline (
  id bigint generated always as identity primary key,
  organization_id uuid not null references portal.organizations (id),
  kind text not null check (kind in ('note', 'call', 'email', 'lead_created', 'stage_change')),
  title text not null check (length(title) between 1 and 300),
  body text check (body is null or length(body) <= 4000),
  actor_admin_id uuid references portal.admins (id),
  created_at timestamptz not null default now()
);
create index crm_timeline_org_idx on portal.crm_timeline (organization_id, created_at);
create trigger crm_timeline_append_only
  before update or delete on portal.crm_timeline
  for each row execute function portal.refuse_change();

alter table portal.crm_contacts enable row level security;
alter table portal.crm_deals enable row level security;
alter table portal.crm_deal_stage_history enable row level security;
alter table portal.crm_timeline enable row level security;

-- ------------------------------------------------------------ functions
create function portal.crm_stage_label(stage text) returns text
language sql
immutable
set search_path = ''
as $$
  select case stage
    when 'to_contact' then 'To contact' when 'contacted' then 'Contacted'
    when 'meeting_scheduled' then 'Meeting scheduled' when 'in_conversation' then 'In conversation'
    when 'proposal_sent' then 'Proposal sent' when 'won' then 'Won' when 'nurture' then 'Nurture'
    when 'partner_referral' then 'Partner / referral' else 'Lost' end;
$$;

-- Add a lead: organization, main contact, first deal, history and timeline, in one transaction.
create function portal.crm_create_lead(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org_id uuid;
  deal_id uuid;
  tag_list text[] := coalesce(array(select jsonb_array_elements_text(coalesce(p -> 'tags', '[]'::jsonb))), '{}');
begin
  perform portal.require_owner(admin_id);
  if length(trim(coalesce(p ->> 'organizationName', ''))) = 0
     or length(trim(coalesce(p ->> 'contactName', ''))) = 0 then
    raise exception 'portal:invalid_input';
  end if;

  insert into portal.organizations (name, lifecycle, source, tags)
  values (trim(p ->> 'organizationName'), 'lead', nullif(trim(coalesce(p ->> 'source', '')), ''), tag_list)
  returning id into org_id;

  insert into portal.crm_contacts (organization_id, name, email, title, phone, is_main)
  values (org_id, trim(p ->> 'contactName'), nullif(lower(trim(coalesce(p ->> 'email', ''))), ''),
          nullif(trim(coalesce(p ->> 'title', '')), ''), nullif(trim(coalesce(p ->> 'phone', '')), ''), true);

  insert into portal.crm_deals (organization_id, title, need, next_step, follow_up_on)
  values (org_id, trim(p ->> 'organizationName'), nullif(trim(coalesce(p ->> 'need', '')), ''),
          nullif(trim(coalesce(p ->> 'nextStep', '')), ''), (p ->> 'followUpOn')::date)
  returning id into deal_id;

  insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by)
  values (deal_id, null, 'to_contact', admin_id);
  insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
  values (org_id, 'lead_created', 'Lead created', admin_id);
  perform portal.log_activity(org_id, admin_id, 'lead_created', 'organization', org_id);

  return jsonb_build_object('organizationId', org_id, 'dealId', deal_id);
end;
$$;

-- The board: every open deal, with its organization and main contact.
create function portal.crm_board(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'dealId', d.id, 'organizationId', o.id, 'organizationName', o.name,
    'stage', d.stage, 'contactName', c.name, 'source', o.source,
    'followUpOn', d.follow_up_on, 'nextStep', d.next_step, 'lifecycle', o.lifecycle)
    order by d.created_at), '[]'::jsonb)
  from portal.crm_deals d
  join portal.organizations o on o.id = d.organization_id
  left join lateral (
    select x.name from portal.crm_contacts x where x.organization_id = o.id
    order by x.is_main desc, x.created_at limit 1
  ) c on true
  where d.stage <> 'lost' and o.archived_at is null;
$$;

-- The contacts list: leads and clients in one list.
create function portal.crm_list_contacts(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'organizationId', o.id, 'name', o.name, 'lifecycle', o.lifecycle, 'tags', to_jsonb(o.tags),
    'source', o.source, 'contactName', c.name,
    'stage', d.stage, 'followUpOn', d.follow_up_on,
    'lastActivityAt', greatest(o.updated_at, (select max(t.created_at) from portal.crm_timeline t where t.organization_id = o.id)))
    order by o.name), '[]'::jsonb)
  from portal.organizations o
  left join lateral (
    select x.name from portal.crm_contacts x where x.organization_id = o.id
    order by x.is_main desc, x.created_at limit 1
  ) c on true
  left join lateral (
    select y.stage, y.follow_up_on from portal.crm_deals y where y.organization_id = o.id
    order by (y.stage = 'lost'), y.created_at desc limit 1
  ) d on true
  where o.archived_at is null;
$$;

-- One record: organization, contacts, deals, timeline.
create function portal.crm_get_contact(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  org portal.organizations;
begin
  select * into org from portal.organizations where id = (p ->> 'organizationId')::uuid;
  if not found then
    return null;
  end if;
  return jsonb_build_object(
    'organization', jsonb_build_object(
      'id', org.id, 'name', org.name, 'lifecycle', org.lifecycle, 'source', org.source,
      'tags', to_jsonb(org.tags), 'createdAt', org.created_at),
    'contacts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', c.id, 'name', c.name, 'email', c.email, 'title', c.title, 'phone', c.phone, 'isMain', c.is_main)
        order by c.is_main desc, c.created_at)
      from portal.crm_contacts c where c.organization_id = org.id), '[]'::jsonb),
    'deals', coalesce((select jsonb_agg(jsonb_build_object(
        'id', d.id, 'title', d.title, 'need', d.need, 'stage', d.stage, 'nextStep', d.next_step,
        'followUpOn', d.follow_up_on, 'valueEstimate', d.value_estimate, 'wonAt', d.won_at)
        order by d.created_at desc)
      from portal.crm_deals d where d.organization_id = org.id), '[]'::jsonb),
    'timeline', coalesce((select jsonb_agg(jsonb_build_object(
        'id', t.id, 'kind', t.kind, 'title', t.title, 'body', t.body, 'createdAt', t.created_at)
        order by t.created_at desc, t.id desc)
      from portal.crm_timeline t where t.organization_id = org.id), '[]'::jsonb)
  );
end;
$$;

-- Move a deal to another stage. Logged in the history and on the timeline.
create function portal.crm_move_stage(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.crm_deals;
  new_stage text := p ->> 'stage';
begin
  perform portal.require_owner(admin_id);
  select * into d from portal.crm_deals where id = (p ->> 'dealId')::uuid for update;
  if not found then
    raise exception 'portal:not_found';
  end if;
  if new_stage is null or new_stage not in
     ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent',
      'won', 'nurture', 'partner_referral', 'lost') then
    raise exception 'portal:invalid_input';
  end if;
  if new_stage = d.stage then
    return jsonb_build_object('stage', d.stage);
  end if;

  update portal.crm_deals set
    stage = new_stage,
    won_at = case when new_stage = 'won' then portal.p_now(p) else null end,
    lost_at = case when new_stage = 'lost' then portal.p_now(p) else null end
  where id = d.id;
  insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by)
  values (d.id, d.stage, new_stage, admin_id);
  insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
  values (d.organization_id, 'stage_change',
          'Stage: ' || portal.crm_stage_label(d.stage) || ' to ' || portal.crm_stage_label(new_stage), admin_id);
  perform portal.log_activity(d.organization_id, admin_id, 'deal_stage_changed', 'deal', d.id,
    jsonb_build_object('from', d.stage, 'to', new_stage));
  return jsonb_build_object('stage', new_stage);
end;
$$;

-- A note on a record's timeline.
create function portal.crm_add_note(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org_id uuid := (p ->> 'organizationId')::uuid;
  text_body text := trim(coalesce(p ->> 'body', ''));
begin
  perform portal.require_owner(admin_id);
  if not exists (select 1 from portal.organizations where id = org_id) then
    raise exception 'portal:not_found';
  end if;
  if length(text_body) = 0 or length(text_body) > 4000 then
    raise exception 'portal:invalid_input';
  end if;
  insert into portal.crm_timeline (organization_id, kind, title, body, actor_admin_id)
  values (org_id, 'note', 'Note', text_body, admin_id);
  perform portal.log_activity(org_id, admin_id, 'crm_note_added', 'organization', org_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- Next step and follow-up date on a deal.
create function portal.crm_set_follow_up(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.crm_deals;
begin
  perform portal.require_owner(admin_id);
  select * into d from portal.crm_deals where id = (p ->> 'dealId')::uuid for update;
  if not found then
    raise exception 'portal:not_found';
  end if;
  update portal.crm_deals set
    follow_up_on = (p ->> 'followUpOn')::date,
    next_step = nullif(trim(coalesce(p ->> 'nextStep', '')), '')
  where id = d.id;
  return jsonb_build_object('ok', true);
end;
$$;

-- ======================================================================= grants
-- Same lock as every earlier migration: only the API's service role may call these.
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
