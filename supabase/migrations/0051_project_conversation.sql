-- Project conversation (Phase 5d). DRAFT until the owner approves; do not apply before then.
-- One running conversation per project for questions that belong to no deliverable. Everyone on the client
-- team and the owner can write; nothing is edited or deleted. It is the client's Messages screen.
-- Adds one table and four functions. Replaces nothing. No existing row changes.
--  - A project must not be closed to take a message (wrong_phase).
--  - A client sees only their own organization's project; the assistant can read but not write (route rule).
--  - Writing is logged (comment_added on the project).

create table portal.project_comments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  project_id uuid not null,
  author_person_id uuid references portal.people (id),
  author_admin_id uuid references portal.admins (id),
  body text not null check (length(body) between 1 and 4000),
  created_at timestamptz not null default now(),
  constraint project_comments_project_fk foreign key (project_id, organization_id) references portal.projects (id, organization_id),
  constraint project_comments_one_author check (num_nonnulls(author_person_id, author_admin_id) = 1)
);
create index project_comments_project_idx on portal.project_comments (project_id, created_at);
alter table portal.project_comments enable row level security;
create trigger project_comments_append_only before update or delete on portal.project_comments
  for each row execute function portal.refuse_change();

-- The messages of one project, oldest first, in the same shape as round comments.
create function portal.project_comments_of(project uuid) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id,
           'authorKind', case when c.author_admin_id is not null then 'owner' else 'client' end,
           'authorName', case when c.author_person_id is not null then nullif(pe.display_name, '') end,
           'body', c.body, 'createdAt', c.created_at) order by c.created_at, c.id), '[]'::jsonb)
    from portal.project_comments c
    left join portal.people pe on pe.id = c.author_person_id
   where c.project_id = project;
$$;

-- The client's current project: the newest one that is not closed, else the newest.
create function portal.client_project_of(person uuid) returns portal.projects
language sql
stable
set search_path = ''
as $$
  select pr.* from portal.people pe
    join portal.projects pr on pr.organization_id = pe.organization_id
   where pe.id = person and pe.active
   order by (pr.phase <> 'closed') desc, pr.created_at desc
   limit 1;
$$;

create function portal.client_list_project_comments(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  pr portal.projects := portal.client_project_of((p ->> 'personId')::uuid);
begin
  if pr.id is null then return jsonb_build_object('comments', '[]'::jsonb); end if;
  return jsonb_build_object('comments', portal.project_comments_of(pr.id));
end;
$$;

create function portal.client_add_project_comment(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  text_body text := btrim(coalesce(p ->> 'body', ''));
  pr portal.projects := portal.client_project_of(person);
begin
  if text_body = '' or length(text_body) > 4000 then perform portal.err('invalid_input'); end if;
  if pr.id is null then perform portal.err('not_found'); end if;
  if pr.phase = 'closed' then perform portal.err('wrong_phase'); end if;
  insert into portal.project_comments (organization_id, project_id, author_person_id, body, created_at)
  values (pr.organization_id, pr.id, person, text_body, portal.p_now(p));
  perform portal.log_person_activity(pr.organization_id, person, 'comment_added', 'project', pr.id,
    jsonb_build_object('title', pr.name));
  return jsonb_build_object('comments', portal.project_comments_of(pr.id));
end;
$$;

create function portal.admin_list_project_comments(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  if not exists (select 1 from portal.projects where id = (p ->> 'projectId')::uuid) then perform portal.err('not_found'); end if;
  return jsonb_build_object('comments', portal.project_comments_of((p ->> 'projectId')::uuid));
end;
$$;

create function portal.admin_add_project_comment(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  text_body text := btrim(coalesce(p ->> 'body', ''));
  pr portal.projects;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  if text_body = '' or length(text_body) > 4000 then perform portal.err('invalid_input'); end if;
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  if pr.phase = 'closed' then perform portal.err('wrong_phase'); end if;
  insert into portal.project_comments (organization_id, project_id, author_admin_id, body, created_at)
  values (pr.organization_id, pr.id, admin_id, text_body, portal.p_now(p));
  perform portal.log_activity(pr.organization_id, admin_id, 'comment_added', 'project', pr.id,
    jsonb_build_object('title', pr.name));
  return jsonb_build_object('comments', portal.project_comments_of(pr.id));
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
