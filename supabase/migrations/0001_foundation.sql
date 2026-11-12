-- Phase 1 foundation: identity, people limit, sign-in log.
-- Tables live in the "portal" schema. anon and authenticated get NO access;
-- only the API (service_role) reads and writes. Row-level security is on as a
-- second lock; client policies are added per feature in later phases.

create schema if not exists portal;

create table portal.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0),
  status text not null default 'active' check (status in ('active', 'closed')),
  people_limit integer not null default 3 check (people_limit between 1 and 50),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table portal.people (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  auth_user_id uuid unique,
  email text not null,
  display_name text not null default '',
  role text not null default 'member' check (role in ('member', 'approver')),
  active boolean not null default true,
  reminders_on boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint people_email_lowercase check (email = lower(email))
);
-- one email belongs to one client (decision, plan section 2.2)
create unique index people_email_key on portal.people (email);
create index people_org_idx on portal.people (organization_id);

create table portal.admins (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid unique,
  email text not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  constraint admins_email_lowercase check (email = lower(email))
);
create unique index admins_email_key on portal.admins (email);

create table portal.sign_in_log (
  id bigint generated always as identity primary key,
  person_id uuid references portal.people (id),
  admin_id uuid references portal.admins (id),
  organization_id uuid references portal.organizations (id),
  event text not null check (event in
    ('code_requested', 'code_refused_cap', 'signed_in', 'signed_out', 'signed_out_idle')),
  created_at timestamptz not null default now(),
  -- never store codes, tokens or signed links in this table
  constraint sign_in_log_who check (person_id is not null or admin_id is not null)
);
create index sign_in_log_person_idx on portal.sign_in_log (person_id, event, created_at);
create index sign_in_log_admin_idx on portal.sign_in_log (admin_id, event, created_at);
create index sign_in_log_org_idx on portal.sign_in_log (organization_id, created_at);

-- People limit (R3): refuse an active person beyond the organization's limit.
-- Locks the organization row first so two simultaneous invitations cannot both pass.
create function portal.enforce_people_limit() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  allowed integer;
  current_count integer;
begin
  if new.active is not true then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.active is true and old.organization_id = new.organization_id then
    return new;
  end if;

  select people_limit into allowed
    from portal.organizations where id = new.organization_id for update;
  if not found then
    raise exception 'organization not found' using errcode = 'foreign_key_violation';
  end if;

  select count(*) into current_count
    from portal.people
   where organization_id = new.organization_id
     and active
     and id is distinct from new.id;

  if current_count >= allowed then
    raise exception 'people limit reached for this organization (%)', allowed
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger people_limit_guard
  before insert or update of active, organization_id on portal.people
  for each row execute function portal.enforce_people_limit();

-- Lowering the limit below the current active count is refused.
create function portal.guard_limit_change() returns trigger
language plpgsql
set search_path = ''
as $$
declare current_count integer;
begin
  select count(*) into current_count
    from portal.people where organization_id = new.id and active;
  if new.people_limit < current_count then
    raise exception 'limit % is below the % active people', new.people_limit, current_count
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger organizations_limit_guard
  before update of people_limit on portal.organizations
  for each row execute function portal.guard_limit_change();

-- Default is deny.
alter table portal.organizations enable row level security;
alter table portal.people enable row level security;
alter table portal.admins enable row level security;
alter table portal.sign_in_log enable row level security;
