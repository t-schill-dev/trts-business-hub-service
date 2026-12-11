-- Client inbox (0060): one place for everything a client wrote, on the Messages page.
-- Clients write in four places: project Messages, a step, a deliverable round and a requirement. Each is kept
-- where it was written. This adds a read-only merge of the four, what each staff member has already seen, and
-- three functions for the screen. No existing row or function changes. Replying uses the existing project
-- message function (any active staff member may reply, owner or assistant).

create table portal.client_inbox_reads (
  admin_id uuid not null references portal.admins (id),
  organization_id uuid not null references portal.organizations (id) on delete cascade,
  seen_at timestamptz not null,
  primary key (admin_id, organization_id)
);
alter table portal.client_inbox_reads enable row level security;

-- Every comment from the four places, in one shape. org null means all organizations.
create function portal.inbox_comments(org uuid default null)
returns table (id uuid, organization_id uuid, area text, context text, body text, created_at timestamptz,
               from_client boolean, author_name text)
language sql
stable
set search_path = ''
as $$
  select m.id, m.organization_id, m.area, m.context, m.body, m.created_at, m.author_person_id is not null,
         case when m.author_person_id is not null then nullif(pe.display_name, '') end
    from (
      select c.id, c.organization_id, 'message'::text area, null::text context, c.body, c.created_at, c.author_person_id
        from portal.project_comments c
      union all
      select c.id, c.organization_id, 'step', s.title, c.body, c.created_at, c.author_person_id
        from portal.step_comments c join portal.steps s on s.id = c.step_id
      union all
      select c.id, c.organization_id, 'deliverable', d.title, c.body, c.created_at, c.author_person_id
        from portal.round_comments c
        join portal.deliverable_rounds r on r.id = c.round_id
        join portal.deliverables d on d.id = r.deliverable_id
      union all
      select c.id, c.organization_id, 'requirement', left(q.body, 60), c.body, c.created_at, c.author_person_id
        from portal.requirement_comments c join portal.requirements q on q.id = c.requirement_id
    ) m
    left join portal.people pe on pe.id = m.author_person_id
   where org is null or m.organization_id = org;
$$;

-- Clients who wrote lately or have something unread, unread first. Counts are per staff member.
create function portal.admin_client_inbox(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  at_time timestamptz := portal.p_now(p);
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  return (
    with mine as (
      select x.*, coalesce(r.seen_at, '-infinity'::timestamptz) as seen_at
        from portal.inbox_comments() x
        left join portal.client_inbox_reads r on r.admin_id = me and r.organization_id = x.organization_id
       where x.from_client
    ),
    per as (
      select m.organization_id,
             count(*) filter (where m.created_at > m.seen_at) as unread,
             max(m.created_at) as last_at
        from mine m
       group by m.organization_id
      having count(*) filter (where m.created_at > m.seen_at) > 0 or max(m.created_at) > at_time - interval '30 days'
    ),
    shown as (
      select per.*, o.name,
             (select pr.id from portal.projects pr where pr.organization_id = per.organization_id and pr.phase <> 'closed'
               order by pr.created_at desc limit 1) as project_id
        from per join portal.organizations o on o.id = per.organization_id
       order by (per.unread > 0) desc, per.last_at desc
       limit 40
    )
    select jsonb_build_object(
      'unreadTotal', coalesce((select sum(unread) from per), 0),
      'clients', coalesce((select jsonb_agg(jsonb_build_object(
          'organizationId', s.organization_id, 'name', s.name, 'unread', s.unread, 'lastAt', s.last_at,
          'projectId', s.project_id,
          'last', (select jsonb_build_object('area', l.area, 'context', l.context, 'body', left(l.body, 160), 'authorName', l.author_name)
                     from mine l where l.organization_id = s.organization_id order by l.created_at desc, l.id limit 1))
        order by (s.unread > 0) desc, s.last_at desc) from shown s), '[]'::jsonb)));
end;
$$;

-- One client's conversation across all four places, oldest first (the latest 60), from both sides.
create function portal.admin_client_inbox_thread(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  org uuid := (p ->> 'organizationId')::uuid;
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  if not exists (select 1 from portal.organizations where id = org) then perform portal.err('not_found'); end if;
  return jsonb_build_object(
    'organizationId', org,
    'name', (select name from portal.organizations where id = org),
    'projectId', (select pr.id from portal.projects pr where pr.organization_id = org and pr.phase <> 'closed' order by pr.created_at desc limit 1),
    'comments', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', t.id, 'area', t.area, 'context', t.context, 'body', t.body, 'createdAt', t.created_at,
          'fromClient', t.from_client, 'authorName', t.author_name) order by t.created_at, t.id)
        from (select * from portal.inbox_comments(org) order by created_at desc, id limit 60) t), '[]'::jsonb));
end;
$$;

-- This staff member has read this client's messages up to now. Their own mark; nobody else's count changes.
create function portal.admin_client_inbox_seen(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  if not exists (select 1 from portal.organizations where id = org) then perform portal.err('not_found'); end if;
  insert into portal.client_inbox_reads (admin_id, organization_id, seen_at)
  values (me, org, portal.p_now(p))
  on conflict (admin_id, organization_id) do update set seen_at = greatest(portal.client_inbox_reads.seen_at, excluded.seen_at);
  return jsonb_build_object('ok', true);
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
