-- Phase 2: admin console. Projects, step templates, steps (basic form; the
-- client-side steps engine comes in Phase 3), private notes, activity log,
-- invitations. The approver moves from a flag on the person to the project.
--
-- All admin reads and writes go through the functions at the bottom. The API
-- calls them with the service key after checking the admin session (aal2).
-- Nobody else can execute them (see the grants at the end).

-- ---------------------------------------------------------------- organizations
-- 'draft' = saved in the Add client wizard, invitations not sent yet.
alter table portal.organizations drop constraint organizations_status_check;
alter table portal.organizations
  add constraint organizations_status_check check (status in ('draft', 'active', 'closed'));
alter table portal.organizations
  add constraint organizations_name_length check (length(name) <= 200);

-- ----------------------------------------------------------------------- people
-- A person can sign in only once an invitation has gone out (invited_at set).
alter table portal.people add column invited_at timestamptz;
alter table portal.people add column last_invited_at timestamptz;
alter table portal.people add column invite_count integer not null default 0;
-- People added before this migration were invited by hand in Phase 1.
update portal.people set invited_at = created_at, last_invited_at = created_at, invite_count = 1;
alter table portal.people
  add constraint people_display_name_length check (length(display_name) <= 120);
-- Lets a project point at "a person of the same organization" (composite key below).
alter table portal.people add constraint people_id_org_key unique (id, organization_id);
-- The approver is stored on the project now, never on the person.
alter table portal.people drop column role;

-- --------------------------------------------------------------------- projects
create table portal.projects (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  name text not null check (length(trim(name)) > 0 and length(name) <= 200),
  phase text not null default 'onboarding' check (phase in ('onboarding', 'project', 'closed')),
  approver_person_id uuid,
  included_rounds integer not null default 2 check (included_rounds between 0 and 10),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- the approver must belong to the same organization
  constraint projects_approver_same_org foreign key (approver_person_id, organization_id)
    references portal.people (id, organization_id)
);
create index projects_org_idx on portal.projects (organization_id);
create index projects_approver_idx on portal.projects (approver_person_id);

-- ------------------------------------------------------------------ step lists
create table portal.step_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0 and length(name) <= 120),
  stage text not null default 'onboarding' check (stage in ('onboarding', 'project')),
  is_default boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index step_templates_one_default on portal.step_templates (stage) where is_default;

create table portal.step_template_items (
  id uuid primary key default gen_random_uuid(),
  template_id uuid not null references portal.step_templates (id) on delete cascade,
  sort_order integer not null,
  type text not null check (type in ('upload_request', 'external_link', 'acknowledge', 'approval', 'info')),
  for_whom text not null check (for_whom in ('client_team', 'approver', 'owner')),
  title text not null check (length(trim(title)) > 0 and length(title) <= 200),
  body text not null default '' check (length(body) <= 4000),
  default_link text check (default_link is null or (default_link ~ '^https://' and length(default_link) <= 2000)),
  -- which wizard link fills this step: the agreement, deposit invoice or kickoff booking link
  link_slot text check (link_slot in ('agreement', 'deposit_invoice', 'kickoff')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (template_id, sort_order)
);

create table portal.steps (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references portal.projects (id),
  type text not null check (type in ('upload_request', 'external_link', 'acknowledge', 'approval', 'info')),
  for_whom text not null check (for_whom in ('client_team', 'approver', 'owner')),
  title text not null check (length(trim(title)) > 0 and length(title) <= 200),
  body text not null default '' check (length(body) <= 4000),
  link text check (link is null or (link ~ '^https://' and length(link) <= 2000)),
  link_slot text check (link_slot in ('agreement', 'deposit_invoice', 'kickoff')),
  sort_order integer not null,
  due_at timestamptz,
  status text not null default 'open' check (status in ('open', 'done', 'skipped')),
  completed_by uuid references portal.people (id),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, sort_order)
);
create index steps_project_idx on portal.steps (project_id, status, due_at);

-- ------------------------------------------------------------ private notes
-- Owner only. Clients never get any access to this table.
create table portal.private_notes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  project_id uuid references portal.projects (id),
  body text not null check (length(trim(body)) > 0 and length(body) <= 10000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index private_notes_org_idx on portal.private_notes (organization_id, created_at);

-- ------------------------------------------------------------- activity log
-- Append-only (R12). Never holds note text, codes, tokens or file links.
create table portal.activity_log (
  id bigint generated always as identity primary key,
  organization_id uuid references portal.organizations (id),
  actor_admin_id uuid references portal.admins (id),
  actor_person_id uuid references portal.people (id),
  event text not null check (length(event) <= 60),
  target_type text check (length(target_type) <= 40),
  target_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index activity_log_org_idx on portal.activity_log (organization_id, created_at);

create function portal.refuse_change() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'portal:append_only';
end;
$$;

create trigger activity_log_append_only
  before update or delete on portal.activity_log
  for each row execute function portal.refuse_change();
create trigger sign_in_log_append_only
  before update or delete on portal.sign_in_log
  for each row execute function portal.refuse_change();

-- --------------------------------------------------------- updated_at stamps
create function portal.touch_updated_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger organizations_touch before update on portal.organizations
  for each row execute function portal.touch_updated_at();
create trigger people_touch before update on portal.people
  for each row execute function portal.touch_updated_at();
create trigger projects_touch before update on portal.projects
  for each row execute function portal.touch_updated_at();
create trigger step_templates_touch before update on portal.step_templates
  for each row execute function portal.touch_updated_at();
create trigger step_template_items_touch before update on portal.step_template_items
  for each row execute function portal.touch_updated_at();
create trigger steps_touch before update on portal.steps
  for each row execute function portal.touch_updated_at();
create trigger private_notes_touch before update on portal.private_notes
  for each row execute function portal.touch_updated_at();

-- Default is deny.
alter table portal.projects enable row level security;
alter table portal.step_templates enable row level security;
alter table portal.step_template_items enable row level security;
alter table portal.steps enable row level security;
alter table portal.private_notes enable row level security;
alter table portal.activity_log enable row level security;

-- ------------------------------------------------- default onboarding steps
-- Plan section 5. The owner edits this list in the admin console; each new
-- client starts with a copy.
with t as (
  insert into portal.step_templates (name, stage, is_default)
  values ('Standard onboarding', 'onboarding', true)
  returning id
)
insert into portal.step_template_items (template_id, sort_order, type, for_whom, title, body, link_slot)
select t.id, v.sort_order, v.type, v.for_whom, v.title, v.body, v.link_slot
from t, (values
  (1, 'info', 'client_team', 'Welcome to your project space',
   'This portal is the place for files, approvals and questions. You will always see one next step at a time. Saige replies within 3 business days.',
   null),
  (2, 'info', 'client_team', 'Your proposal',
   'The proposal you approved, to view or download at any time.',
   null),
  (3, 'external_link', 'client_team', 'Sign the Services Agreement',
   'This happens outside the portal, in PandaDoc. Once it is signed, the signed copy appears under Signed documents.',
   'agreement'),
  (4, 'external_link', 'client_team', 'Pay the deposit invoice (25%)',
   'This happens outside the portal, on the invoice page. The step is marked done once the payment arrives.',
   'deposit_invoice'),
  (5, 'upload_request', 'client_team', 'Upload your documents',
   'Share the source material for your course. Each item shows Received once it is here.',
   null),
  (6, 'acknowledge', 'client_team', 'Review the course material',
   'Take a look at the material and confirm when you have reviewed it.',
   null),
  (7, 'external_link', 'client_team', 'Book your kickoff call',
   'This happens outside the portal, in the booking calendar. Pick a time that suits your team.',
   'kickoff')
) as v (sort_order, type, for_whom, title, body, link_slot);

-- ===================================================================== helpers

create function portal.err(reason text) returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'portal:%', reason;
end;
$$;

create function portal.log_activity(
  org uuid, admin_id uuid, event text, target_type text, target_id uuid, details jsonb default '{}'::jsonb
) returns void
language sql
set search_path = ''
as $$
  insert into portal.activity_log (organization_id, actor_admin_id, event, target_type, target_id, details)
  values (org, admin_id, event, target_type, target_id, coalesce(details, '{}'::jsonb));
$$;

-- Month boundaries in US Eastern time (plan R32).
create function portal.month_start(at_time timestamptz, months_back integer) returns timestamptz
language sql
stable
set search_path = ''
as $$
  select (date_trunc('month', at_time at time zone 'America/New_York')
          - make_interval(months => months_back)) at time zone 'America/New_York';
$$;

create function portal.p_now(p jsonb) returns timestamptz
language sql
stable
set search_path = ''
as $$
  select coalesce((p ->> 'now')::timestamptz, now());
$$;

create function portal.step_json(s portal.steps) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', s.id, 'type', s.type, 'forWhom', s.for_whom, 'title', s.title, 'body', s.body,
    'link', s.link, 'linkSlot', s.link_slot, 'sortOrder', s.sort_order, 'dueAt', s.due_at,
    'status', s.status);
$$;

-- Insert a list of steps (from the wizard) into a project, in the given order.
create function portal.insert_steps(project uuid, items jsonb) returns void
language plpgsql
set search_path = ''
as $$
declare
  item jsonb;
  n integer := 0;
begin
  if jsonb_typeof(items) is distinct from 'array' then
    perform portal.err('invalid_steps');
  end if;
  for item in select value from jsonb_array_elements(items) loop
    n := n + 1;
    insert into portal.steps (project_id, type, for_whom, title, body, link, link_slot, sort_order)
    values (
      project,
      item ->> 'type',
      coalesce(item ->> 'forWhom', 'client_team'),
      item ->> 'title',
      coalesce(item ->> 'body', ''),
      nullif(trim(coalesce(item ->> 'link', '')), ''),
      item ->> 'linkSlot',
      n
    );
  end loop;
end;
$$;

-- ============================================================ admin functions
-- Every function takes one jsonb argument "p" and returns jsonb, so the API
-- calls them all the same way. p.adminId is the admin who acts (logged).

-- All clients list.
create function portal.admin_list_clients(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with b as (
    select portal.month_start(portal.p_now(p), 0) as this_month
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
      'lastActivityAt', last_activity, 'createdAt', created_at)
    -- closed clients last; otherwise whoever has gone longest without activity first
    order by (status = 'closed'), last_activity asc nulls first, name), '[]'::jsonb)
  from rows;
$$;

-- One client page.
create function portal.admin_get_client(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  org portal.organizations;
  now_at timestamptz := portal.p_now(p);
  this_month timestamptz := portal.month_start(portal.p_now(p), 0);
  last_month timestamptz := portal.month_start(portal.p_now(p), 1);
begin
  select * into org from portal.organizations where id = (p ->> 'organizationId')::uuid;
  if not found then
    return null;
  end if;

  return jsonb_build_object(
    'organization', jsonb_build_object(
      'id', org.id, 'name', org.name, 'status', org.status, 'peopleLimit', org.people_limit,
      'createdAt', org.created_at),
    'projects', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', pr.id, 'name', pr.name, 'phase', pr.phase,
        'approverPersonId', pr.approver_person_id, 'includedRounds', pr.included_rounds,
        'steps', coalesce((select jsonb_agg(portal.step_json(s) order by s.sort_order)
                             from portal.steps s where s.project_id = pr.id), '[]'::jsonb))
        order by pr.created_at)
      from portal.projects pr where pr.organization_id = org.id), '[]'::jsonb),
    'people', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', x.id, 'email', x.email, 'displayName', x.display_name, 'active', x.active,
        'invitedAt', x.invited_at, 'lastInvitedAt', x.last_invited_at, 'inviteCount', x.invite_count,
        'lastSignInAt', (select max(l.created_at) from portal.sign_in_log l
                          where l.person_id = x.id and l.event = 'signed_in'),
        'codesThisMonth', (select count(*) from portal.sign_in_log l where l.person_id = x.id
                            and l.event in ('code_requested', 'code_refused_cap') and l.created_at >= this_month),
        'codesLastMonth', (select count(*) from portal.sign_in_log l where l.person_id = x.id
                            and l.event in ('code_requested', 'code_refused_cap')
                            and l.created_at >= last_month and l.created_at < this_month),
        'signInsThisMonth', (select count(*) from portal.sign_in_log l where l.person_id = x.id
                              and l.event = 'signed_in' and l.created_at >= this_month),
        'signInsLastMonth', (select count(*) from portal.sign_in_log l where l.person_id = x.id
                              and l.event = 'signed_in' and l.created_at >= last_month and l.created_at < this_month))
        order by x.active desc, x.created_at)
      from portal.people x where x.organization_id = org.id), '[]'::jsonb),
    'notes', coalesce((
      select jsonb_agg(jsonb_build_object('id', n.id, 'body', n.body, 'createdAt', n.created_at,
                                          'updatedAt', n.updated_at) order by n.created_at desc)
      from portal.private_notes n where n.organization_id = org.id), '[]'::jsonb),
    'activity', coalesce((
      select jsonb_agg(a.j order by a.created_at desc)
      from (
        select jsonb_build_object('event', l.event, 'targetType', l.target_type, 'targetId', l.target_id,
                                  'details', l.details, 'at', l.created_at) as j, l.created_at
          from portal.activity_log l where l.organization_id = org.id
         order by l.created_at desc limit 50
      ) a), '[]'::jsonb),
    'now', now_at
  );
end;
$$;

-- Add client wizard: organization, project, contacts, approver and steps in
-- one transaction. Saved as a draft; invitations are sent separately.
create function portal.admin_create_client(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org_id uuid;
  project_id uuid;
  contact jsonb;
  person_id uuid;
  approver_id uuid;
  approver_index integer := (p ->> 'approverIndex')::integer;
  idx integer := 0;
  people_out jsonb := '[]'::jsonb;
  v_email text;
  contacts jsonb := p -> 'contacts';
begin
  if jsonb_typeof(contacts) is distinct from 'array' or jsonb_array_length(contacts) = 0 then
    perform portal.err('contacts_required');
  end if;
  if approver_index is null or approver_index < 0 or approver_index >= jsonb_array_length(contacts) then
    perform portal.err('approver_required');
  end if;

  insert into portal.organizations (name, status, people_limit)
  values (trim(p -> 'organization' ->> 'name'), 'draft',
          coalesce((p -> 'organization' ->> 'peopleLimit')::integer, 3))
  returning id into org_id;

  for contact in select value from jsonb_array_elements(contacts) loop
    v_email := lower(trim(contact ->> 'email'));
    if exists (select 1 from portal.admins a where a.email = v_email) then
      perform portal.err('email_in_use');
    end if;
    if exists (select 1 from portal.people x where x.email = v_email) then
      perform portal.err('email_in_use');
    end if;
    insert into portal.people (organization_id, email, display_name)
    values (org_id, v_email, trim(coalesce(contact ->> 'displayName', '')))
    returning id into person_id;
    if idx = approver_index then
      approver_id := person_id;
    end if;
    people_out := people_out || jsonb_build_object('id', person_id, 'email', v_email);
    idx := idx + 1;
  end loop;

  insert into portal.projects (organization_id, name, approver_person_id)
  values (org_id, trim(p -> 'project' ->> 'name'), approver_id)
  returning id into project_id;

  perform portal.insert_steps(project_id, coalesce(p -> 'steps', '[]'::jsonb));

  perform portal.log_activity(org_id, admin_id, 'client_created', 'organization', org_id,
    jsonb_build_object('people', jsonb_array_length(contacts)));

  return jsonb_build_object('organizationId', org_id, 'projectId', project_id, 'people', people_out);
end;
$$;

create function portal.admin_update_client(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
begin
  update portal.organizations set name = trim(p ->> 'name') where id = org_id;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(org_id, (p ->> 'adminId')::uuid, 'client_renamed', 'organization', org_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- People to invite: one person (resend) or everyone at a client not yet invited.
create function portal.admin_invite_targets(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'personId', x.id, 'organizationId', x.organization_id, 'email', x.email,
      'displayName', x.display_name, 'organizationName', o.name,
      'invitedAt', x.invited_at, 'lastInvitedAt', x.last_invited_at)
    order by x.created_at), '[]'::jsonb)
  from portal.people x
  join portal.organizations o on o.id = x.organization_id
  where x.active and o.status <> 'closed'
    and (
      (p ? 'personId' and x.id = (p ->> 'personId')::uuid)
      or (p ? 'organizationId' and not p ? 'personId'
          and x.organization_id = (p ->> 'organizationId')::uuid and x.invited_at is null)
    );
$$;

-- Called after the welcome email went out. Opens sign-in for the person and
-- moves a draft client to active.
create function portal.admin_mark_invited(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  now_at timestamptz := portal.p_now(p);
  person portal.people;
begin
  update portal.people
     set invited_at = coalesce(invited_at, now_at),
         last_invited_at = now_at,
         invite_count = invite_count + 1
   where id = (p ->> 'personId')::uuid and active
  returning * into person;
  if not found then perform portal.err('not_found'); end if;

  update portal.organizations set status = 'active'
   where id = person.organization_id and status = 'draft';

  perform portal.log_activity(person.organization_id, (p ->> 'adminId')::uuid,
    case when person.invite_count > 1 then 'invitation_resent' else 'invitation_sent' end,
    'person', person.id);
  return jsonb_build_object('ok', true);
end;
$$;

create function portal.admin_add_person(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  v_email text := lower(trim(p ->> 'email'));
  person_id uuid;
begin
  if not exists (select 1 from portal.organizations where id = org_id and status <> 'closed') then
    perform portal.err('not_found');
  end if;
  if exists (select 1 from portal.admins a where a.email = v_email)
     or exists (select 1 from portal.people x where x.email = v_email) then
    perform portal.err('email_in_use');
  end if;
  insert into portal.people (organization_id, email, display_name)
  values (org_id, v_email, trim(coalesce(p ->> 'displayName', '')))
  returning id into person_id;
  perform portal.log_activity(org_id, (p ->> 'adminId')::uuid, 'person_added', 'person', person_id);
  return jsonb_build_object('personId', person_id);
end;
$$;

-- Remove access. The API then signs the person out everywhere.
create function portal.admin_remove_person(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person portal.people;
begin
  select * into person from portal.people where id = (p ->> 'personId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if exists (select 1 from portal.projects pr
              where pr.approver_person_id = person.id and pr.phase <> 'closed') then
    perform portal.err('is_approver');
  end if;
  update portal.people set active = false where id = person.id;
  perform portal.log_activity(person.organization_id, (p ->> 'adminId')::uuid, 'person_removed', 'person', person.id);
  return jsonb_build_object('authUserId', person.auth_user_id);
end;
$$;

create function portal.admin_set_approver(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  project portal.projects;
begin
  select * into project from portal.projects where id = (p ->> 'projectId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if not exists (select 1 from portal.people x
                  where x.id = (p ->> 'personId')::uuid
                    and x.organization_id = project.organization_id and x.active) then
    perform portal.err('not_found');
  end if;
  update portal.projects set approver_person_id = (p ->> 'personId')::uuid where id = project.id;
  perform portal.log_activity(project.organization_id, (p ->> 'adminId')::uuid, 'approver_changed', 'project',
    project.id, jsonb_build_object('from', project.approver_person_id, 'to', p ->> 'personId'));
  return jsonb_build_object('ok', true);
end;
$$;

create function portal.admin_set_people_limit(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org portal.organizations;
  new_limit integer := (p ->> 'peopleLimit')::integer;
begin
  select * into org from portal.organizations where id = (p ->> 'organizationId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  update portal.organizations set people_limit = new_limit where id = org.id;
  perform portal.log_activity(org.id, (p ->> 'adminId')::uuid, 'people_limit_changed', 'organization', org.id,
    jsonb_build_object('from', org.people_limit, 'to', new_limit));
  return jsonb_build_object('ok', true);
end;
$$;

create function portal.admin_add_note(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  note_id uuid;
begin
  if not exists (select 1 from portal.organizations where id = org_id) then
    perform portal.err('not_found');
  end if;
  insert into portal.private_notes (organization_id, body) values (org_id, p ->> 'body')
  returning id into note_id;
  return jsonb_build_object('noteId', note_id);
end;
$$;

create function portal.admin_update_note(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  update portal.private_notes set body = p ->> 'body' where id = (p ->> 'noteId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

create function portal.admin_delete_note(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  delete from portal.private_notes where id = (p ->> 'noteId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

create function portal.admin_get_default_template(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', t.id, 'name', t.name, 'stage', t.stage, 'updatedAt', t.updated_at,
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'type', i.type, 'forWhom', i.for_whom, 'title', i.title, 'body', i.body,
        'link', i.default_link, 'linkSlot', i.link_slot) order by i.sort_order)
      from portal.step_template_items i where i.template_id = t.id), '[]'::jsonb))
  from portal.step_templates t
  where t.is_default and t.stage = coalesce(p ->> 'stage', 'onboarding') and t.active;
$$;

-- Replace the default template's steps with the list given (in order).
create function portal.admin_save_default_template(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  tpl_id uuid;
  item jsonb;
  n integer := 0;
begin
  select id into tpl_id from portal.step_templates
   where is_default and stage = coalesce(p ->> 'stage', 'onboarding') and active
   for update;
  if not found then perform portal.err('not_found'); end if;
  if jsonb_typeof(p -> 'items') is distinct from 'array' or jsonb_array_length(p -> 'items') = 0 then
    perform portal.err('invalid_steps');
  end if;

  delete from portal.step_template_items i where i.template_id = tpl_id;
  for item in select value from jsonb_array_elements(p -> 'items') loop
    n := n + 1;
    insert into portal.step_template_items
      (template_id, sort_order, type, for_whom, title, body, default_link, link_slot)
    values (tpl_id, n, item ->> 'type', coalesce(item ->> 'forWhom', 'client_team'),
            item ->> 'title', coalesce(item ->> 'body', ''),
            nullif(trim(coalesce(item ->> 'link', '')), ''), item ->> 'linkSlot');
  end loop;
  update portal.step_templates set updated_at = now() where id = tpl_id;
  perform portal.log_activity(null, (p ->> 'adminId')::uuid, 'template_saved', 'step_template', tpl_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- Is this person the named approver of an open project? (used by GET /api/me)
create function portal.is_approver(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select to_jsonb(exists (
    select 1 from portal.projects pr
     where pr.approver_person_id = (p ->> 'personId')::uuid and pr.phase <> 'closed'));
$$;

-- ======================================================================= grants
-- Functions are executable by everyone by default in Postgres. Take that away:
-- only the API's service role may call them.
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
    alter default privileges in schema portal revoke execute on functions from public;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on all tables in schema portal to service_role;
    grant usage, select on all sequences in schema portal to service_role;
  end if;
end
$$;
