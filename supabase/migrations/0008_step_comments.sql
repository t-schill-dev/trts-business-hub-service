-- Comments on steps (plan 12.x, owner 2026-11-18). One comment thread per step,
-- optional per step (off by default). Clients and the owner both read and
-- write the thread, which replaces email about a step. Comments are
-- append-only: no edit or delete, like the activity and sign-in logs.
--
-- Same pattern as 0003 and 0005: portal.* functions with one jsonb argument,
-- called by the API with the service key. Client functions take the person
-- id from the session check and check the step belongs to their own project.

-- ------------------------------------------------------------------ switch
-- Off until the owner turns the thread on for a step.
alter table portal.steps add column comments_on boolean not null default false;

-- ------------------------------------------------------------------- table
create table portal.step_comments (
  id uuid primary key default gen_random_uuid(),
  step_id uuid not null references portal.steps (id),
  organization_id uuid not null references portal.organizations (id),
  author_person_id uuid references portal.people (id),
  author_admin_id uuid references portal.admins (id),
  body text not null check (length(trim(body)) > 0 and length(body) <= 2000),
  created_at timestamptz not null default now(),
  constraint step_comments_one_author check (num_nonnulls(author_person_id, author_admin_id) = 1)
);
create index step_comments_step_idx on portal.step_comments (step_id, created_at);

create trigger step_comments_append_only before update or delete on portal.step_comments
  for each row execute function portal.refuse_change();

-- ---------------------------------------------------------------- client
-- The thread for one step, as the client sees it. Off means no comments at all.
create function portal.client_list_comments(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person_id uuid := (p ->> 'personId')::uuid;
  s portal.steps;
  result jsonb;
begin
  s := portal.client_step_for_update(person_id, (p ->> 'stepId')::uuid);
  if not s.comments_on then return jsonb_build_object('enabled', false, 'comments', '[]'::jsonb); end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id,
           'authorKind', case when c.author_admin_id is not null then 'owner' else 'client' end,
           'authorName', case when c.author_person_id is not null then nullif(pe.display_name, '') end,
           'mine', coalesce(c.author_person_id = person_id, false),
           'body', c.body,
           'createdAt', c.created_at
         ) order by c.created_at, c.id), '[]'::jsonb)
    into result
    from portal.step_comments c
    left join portal.people pe on pe.id = c.author_person_id
   where c.step_id = s.id;
  return jsonb_build_object('enabled', true, 'comments', result);
end;
$$;

-- A client comment. Refused while the owner has the thread off.
create function portal.client_add_comment(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person_id uuid := (p ->> 'personId')::uuid;
  s portal.steps;
  org uuid;
  new_id uuid;
begin
  s := portal.client_step_for_update(person_id, (p ->> 'stepId')::uuid);
  if not s.comments_on then perform portal.err('comments_off'); end if;
  select organization_id into org from portal.projects where id = s.project_id;
  insert into portal.step_comments (step_id, organization_id, author_person_id, body)
  values (s.id, org, person_id, trim(p ->> 'body'))
  returning id into new_id;
  perform portal.log_person_activity(org, person_id, 'comment_added', 'step', s.id,
    jsonb_build_object('title', s.title));
  return jsonb_build_object('ok', true, 'id', new_id);
end;
$$;

-- --------------------------------------------------------------- owner
-- The thread for one step, as the owner sees it, plus its on/off state.
create function portal.admin_list_comments(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  s portal.steps;
  result jsonb;
begin
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id,
           'authorKind', case when c.author_admin_id is not null then 'owner' else 'client' end,
           'authorName', case when c.author_person_id is not null then nullif(pe.display_name, '') end,
           'mine', c.author_admin_id is not null,
           'body', c.body,
           'createdAt', c.created_at
         ) order by c.created_at, c.id), '[]'::jsonb)
    into result
    from portal.step_comments c
    left join portal.people pe on pe.id = c.author_person_id
   where c.step_id = s.id;
  return jsonb_build_object('enabled', s.comments_on, 'comments', result);
end;
$$;

-- An owner reply. Allowed even when the thread is off (the owner can prepare a reply first).
create function portal.admin_add_comment(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  s portal.steps;
  org uuid;
  new_id uuid;
begin
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  select organization_id into org from portal.projects where id = s.project_id;
  insert into portal.step_comments (step_id, organization_id, author_admin_id, body)
  values (s.id, org, admin_id, trim(p ->> 'body'))
  returning id into new_id;
  perform portal.log_activity(org, admin_id, 'comment_added', 'step', s.id,
    jsonb_build_object('title', s.title));
  return jsonb_build_object('ok', true, 'id', new_id);
end;
$$;

-- Turn the thread on or off for one step.
create function portal.admin_set_step_comments(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  enabled boolean := (p ->> 'enabled')::boolean;
  s portal.steps;
  org uuid;
begin
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  if s.comments_on = enabled then return jsonb_build_object('ok', true); end if;
  update portal.steps set comments_on = enabled, updated_at = portal.p_now(p) where id = s.id;
  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_activity(org, admin_id,
    case when enabled then 'step_comments_on' else 'step_comments_off' end,
    'step', s.id, jsonb_build_object('title', s.title));
  return jsonb_build_object('ok', true);
end;
$$;

-- ======================================================================= grants
-- Same as 0005: only the API's service role may run portal functions or
-- read and write portal tables, including the new one.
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
