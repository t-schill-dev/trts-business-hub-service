-- Deliverables (Phase 5a). DRAFT until the owner approves; do not apply before then.
-- A project has an ordered list of deliverables. The first is the design document (made when the
-- project enters the Project phase); each module after it is the next deliverable. A deliverable
-- is locked until the one before it is approved. Rounds (0049) and decisions (0050) come later:
-- here a deliverable can only be waiting on the owner, and nothing can set it to approved yet.
-- Adds one table, a unique key on projects, eight functions, and replaces admin_move_to_project_phase.
-- It also creates the design document for projects that are already in the Project phase.

-- A deliverable must belong to the same organization as its project.
alter table portal.projects add constraint projects_id_org_key unique (id, organization_id);

create table portal.deliverables (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  project_id uuid not null,
  kind text not null default 'module' check (kind in ('design_document', 'module')),
  title text not null check (length(trim(title)) > 0 and length(title) <= 200),
  sort_order integer not null check (sort_order > 0),
  -- the final delivery may be a link instead of a file (used from 0049)
  is_final boolean not null default false,
  -- business days the client has to review each round (decision D3)
  review_days integer not null default 5 check (review_days between 1 and 30),
  status text not null default 'waiting_owner' check (status in ('waiting_owner', 'in_review', 'approved')),
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint deliverables_project_org_fk foreign key (project_id, organization_id)
    references portal.projects (id, organization_id),
  constraint deliverables_order_key unique (project_id, sort_order) deferrable initially deferred,
  constraint deliverables_approved_at check ((status = 'approved') = (approved_at is not null)),
  constraint deliverables_design_not_final check (not (kind = 'design_document' and is_final))
);
create unique index deliverables_one_design_document on portal.deliverables (project_id) where kind = 'design_document';
create unique index deliverables_one_final on portal.deliverables (project_id) where is_final;
create index deliverables_org_idx on portal.deliverables (organization_id, project_id);
alter table portal.deliverables enable row level security;

-- ------------------------------------------------------------------ helpers

-- One deliverable as the screens need it. "state" is derived, never stored:
--   approved | locked (an earlier deliverable is not approved yet) | waiting_owner | in_review
create function portal.deliverable_json(d portal.deliverables, locked boolean) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', d.id, 'kind', d.kind, 'title', d.title, 'sortOrder', d.sort_order, 'isFinal', d.is_final,
    'reviewDays', d.review_days, 'approvedAt', d.approved_at,
    'state', case when d.status = 'approved' then 'approved' when locked then 'locked' else d.status end);
$$;

-- All deliverables of a project in order, each with its derived state.
create function portal.deliverables_of(project uuid) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(portal.deliverable_json(x.d, not x.earlier_done) order by (x.d).sort_order), '[]'::jsonb)
    from (
      select d,
             coalesce(bool_and(d.status = 'approved') over (order by d.sort_order rows between unbounded preceding and 1 preceding), true) as earlier_done
        from portal.deliverables d
       where d.project_id = project
    ) x;
$$;

create function portal.is_active_admin(admin_id uuid) returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from portal.admins where id = admin_id and active);
$$;

-- ----------------------------------------------------------------- owner side

create function portal.admin_list_deliverables(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  pr portal.projects;
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('phase', pr.phase, 'deliverables', portal.deliverables_of(pr.id));
end;
$$;

create function portal.admin_add_deliverable(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  pr portal.projects;
  d portal.deliverables;
  want_final boolean := coalesce((p ->> 'isFinal')::boolean, false);
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if pr.phase <> 'project' then perform portal.err('wrong_phase'); end if;
  if want_final and exists (select 1 from portal.deliverables x where x.project_id = pr.id and x.is_final) then
    perform portal.err('final_exists');
  end if;
  insert into portal.deliverables (organization_id, project_id, kind, title, sort_order, is_final, review_days, created_at, updated_at)
  values (pr.organization_id, pr.id, 'module', btrim(p ->> 'title'),
          coalesce((select max(x.sort_order) from portal.deliverables x where x.project_id = pr.id), 0) + 1,
          want_final, coalesce((p ->> 'reviewDays')::integer, 5), portal.p_now(p), portal.p_now(p))
  returning * into d;
  perform portal.log_activity(pr.organization_id, admin_id, 'deliverable_added', 'deliverable', d.id,
    jsonb_build_object('title', d.title, 'final', d.is_final));
  return portal.deliverables_of(pr.id);
end;
$$;

create function portal.admin_update_deliverable(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.deliverables;
  new_final boolean;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into d from portal.deliverables where id = (p ->> 'deliverableId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if d.status = 'approved' then perform portal.err('already_approved'); end if;
  new_final := case when p ? 'isFinal' then (p ->> 'isFinal')::boolean else d.is_final end;
  if new_final and d.kind = 'design_document' then perform portal.err('invalid_input'); end if;
  if new_final and not d.is_final
     and exists (select 1 from portal.deliverables x where x.project_id = d.project_id and x.is_final) then
    perform portal.err('final_exists');
  end if;
  update portal.deliverables
     set title = case when p ? 'title' then btrim(p ->> 'title') else title end,
         review_days = case when p ? 'reviewDays' then (p ->> 'reviewDays')::integer else review_days end,
         is_final = new_final,
         updated_at = portal.p_now(p)
   where id = d.id
   returning * into d;
  perform portal.log_activity(d.organization_id, admin_id, 'deliverable_updated', 'deliverable', d.id,
    jsonb_build_object('title', d.title, 'final', d.is_final, 'reviewDays', d.review_days));
  return portal.deliverables_of(d.project_id);
end;
$$;

-- Move one place up or down. The design document stays first.
create function portal.admin_move_deliverable(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.deliverables;
  other portal.deliverables;
  dir text := p ->> 'direction';
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  if dir not in ('up', 'down') then perform portal.err('invalid_input'); end if;
  select * into d from portal.deliverables where id = (p ->> 'deliverableId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if d.kind = 'design_document' or d.status = 'approved' then perform portal.err('invalid_input'); end if;
  if dir = 'up' then
    select * into other from portal.deliverables where project_id = d.project_id and sort_order < d.sort_order order by sort_order desc limit 1;
  else
    select * into other from portal.deliverables where project_id = d.project_id and sort_order > d.sort_order order by sort_order limit 1;
  end if;
  -- nothing to swap with, or it would pass the design document or an approved deliverable
  if not found or other.kind = 'design_document' or other.status = 'approved' then perform portal.err('invalid_input'); end if;
  update portal.deliverables set sort_order = case id when d.id then other.sort_order else d.sort_order end,
                                 updated_at = portal.p_now(p)
   where id in (d.id, other.id);
  perform portal.log_activity(d.organization_id, admin_id, 'deliverable_moved', 'deliverable', d.id,
    jsonb_build_object('title', d.title, 'direction', dir));
  return portal.deliverables_of(d.project_id);
end;
$$;

-- Remove a deliverable that has not been approved. The design document cannot be removed.
-- 0049 tightens this: a deliverable with a posted round cannot be removed.
create function portal.admin_remove_deliverable(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.deliverables;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into d from portal.deliverables where id = (p ->> 'deliverableId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if d.kind = 'design_document' or d.status <> 'waiting_owner' then perform portal.err('invalid_input'); end if;
  delete from portal.deliverables where id = d.id;
  perform portal.log_activity(d.organization_id, admin_id, 'deliverable_removed', 'deliverable', d.id,
    jsonb_build_object('title', d.title));
  return portal.deliverables_of(d.project_id);
end;
$$;

-- ---------------------------------------------------------------- client side

-- What "Your project" shows: the person's own organization's current project only.
create function portal.client_list_deliverables(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (select jsonb_build_object('phase', pr.phase, 'projectName', pr.name,
              'deliverables', case when pr.phase = 'onboarding' then '[]'::jsonb else portal.deliverables_of(pr.id) end)
       from portal.people pe
       join portal.projects pr on pr.organization_id = pe.organization_id
      where pe.id = (p ->> 'personId')::uuid and pe.active
      order by (pr.phase <> 'closed') desc, pr.created_at desc
      limit 1),
    jsonb_build_object('phase', null, 'projectName', null, 'deliverables', '[]'::jsonb));
$$;

-- ------------------------------------------------- design document on phase move

-- Same as the earlier version, plus: the project gets its design document when it enters the Project phase.
create or replace function portal.admin_move_to_project_phase(p jsonb) returns jsonb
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
  insert into portal.deliverables (organization_id, project_id, kind, title, sort_order)
  select pr.organization_id, pr.id, 'design_document', 'Design document', 1
   where not exists (select 1 from portal.deliverables x where x.project_id = pr.id);
  perform portal.log_activity(pr.organization_id, (p ->> 'adminId')::uuid, 'phase_changed', 'project', pr.id,
    jsonb_build_object('from', 'onboarding', 'to', 'project'));
  return jsonb_build_object('ok', true);
end;
$$;

-- Projects already in the Project phase get the design document too (nothing else changes).
insert into portal.deliverables (organization_id, project_id, kind, title, sort_order)
select pr.organization_id, pr.id, 'design_document', 'Design document', 1
  from portal.projects pr
 where pr.phase = 'project'
   and not exists (select 1 from portal.deliverables x where x.project_id = pr.id);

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
