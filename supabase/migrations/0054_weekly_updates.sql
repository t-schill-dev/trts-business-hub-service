-- "This week" note (Phase 6c). DRAFT until the owner approves; do not apply before then.
-- The owner writes a short note for a project: summary, progress, next milestone, decisions needed.
-- Never generated. Append-only: a correction is a new note. The client sees the newest on Home and the
-- earlier ones in a list; only their own organization's project, and a project that has no note shows nothing.
-- Adds one table and four functions. Replaces nothing; no existing row changes.
--  - Only the summary is required; the other three may be empty.
--  - A closed project takes no new note (wrong_phase).
--  - Publishing is logged (weekly_update_published). No email in this phase (Phase 7 adds the event).

create table portal.weekly_updates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  project_id uuid not null,
  summary text not null check (length(summary) between 1 and 2000),
  progress text not null default '' check (length(progress) <= 2000),
  next_milestone text not null default '' check (length(next_milestone) <= 2000),
  decisions_needed text not null default '' check (length(decisions_needed) <= 2000),
  published_by_admin uuid not null references portal.admins (id),
  published_at timestamptz not null default now(),
  constraint weekly_updates_project_fk foreign key (project_id, organization_id) references portal.projects (id, organization_id)
);
create index weekly_updates_project_idx on portal.weekly_updates (project_id, published_at desc);
alter table portal.weekly_updates enable row level security;
create trigger weekly_updates_append_only before update or delete on portal.weekly_updates
  for each row execute function portal.refuse_change();

create function portal.weekly_updates_of(project uuid) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', w.id, 'summary', w.summary, 'progress', w.progress, 'nextMilestone', w.next_milestone,
           'decisionsNeeded', w.decisions_needed, 'publishedAt', w.published_at)
         order by w.published_at desc, w.id), '[]'::jsonb)
    from portal.weekly_updates w where w.project_id = project;
$$;

-- The client's current project's notes, newest first (the first is "This week").
create function portal.client_list_weekly_updates(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  pr portal.projects := portal.client_project_of((p ->> 'personId')::uuid);
begin
  if pr.id is null then return jsonb_build_object('updates', '[]'::jsonb); end if;
  return jsonb_build_object('updates', portal.weekly_updates_of(pr.id));
end;
$$;

create function portal.admin_list_weekly_updates(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  if not exists (select 1 from portal.projects where id = (p ->> 'projectId')::uuid) then perform portal.err('not_found'); end if;
  return jsonb_build_object('updates', portal.weekly_updates_of((p ->> 'projectId')::uuid));
end;
$$;

create function portal.admin_publish_weekly_update(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  pr portal.projects;
  summ text := btrim(coalesce(p ->> 'summary', ''));
  prog text := btrim(coalesce(p ->> 'progress', ''));
  nxt text := btrim(coalesce(p ->> 'nextMilestone', ''));
  dec text := btrim(coalesce(p ->> 'decisionsNeeded', ''));
  new_id uuid;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  if summ = '' or length(summ) > 2000 or length(prog) > 2000 or length(nxt) > 2000 or length(dec) > 2000 then perform portal.err('invalid_input'); end if;
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  if pr.phase = 'closed' then perform portal.err('wrong_phase'); end if;
  insert into portal.weekly_updates (organization_id, project_id, summary, progress, next_milestone, decisions_needed, published_by_admin, published_at)
  values (pr.organization_id, pr.id, summ, prog, nxt, dec, admin_id, portal.p_now(p))
  returning id into new_id;
  perform portal.log_activity(pr.organization_id, admin_id, 'weekly_update_published', 'project', pr.id,
    jsonb_build_object('title', pr.name));
  return jsonb_build_object('updates', portal.weekly_updates_of(pr.id));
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
