-- Team messages: one shared team chat plus comments on a contact's record,
-- @mentions, unread counts and an email alert for messages unread after about
-- ten minutes. Staff only: the owner and the assistant both read and write.
-- Clients never reach these tables (API only, service role).

create table portal.team_messages (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references portal.organizations (id), -- null = the team chat
  author_admin_id uuid not null references portal.admins (id),
  body text not null check (length(body) between 1 and 4000),
  mentions uuid[] not null default '{}',
  created_at timestamptz not null default now()
);
create index team_messages_scope_idx on portal.team_messages (organization_id, created_at);
alter table portal.team_messages enable row level security;

-- When each person last looked at a conversation. scope = 'team' or an organization id.
create table portal.team_reads (
  admin_id uuid not null references portal.admins (id),
  scope text not null check (length(scope) between 1 and 64),
  last_read_at timestamptz not null,
  primary key (admin_id, scope)
);
alter table portal.team_reads enable row level security;

-- Messages up to this time were already covered by an alert email.
create table portal.team_alerts (
  admin_id uuid primary key references portal.admins (id),
  alerted_through timestamptz not null
);
alter table portal.team_alerts enable row level security;

-- Messages in one conversation (organizationId, or none for the team chat),
-- oldest first, last 200. Opening it marks it read; "previousReadAt" lets the
-- screen show where the new ones start.
create function portal.team_list(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  org uuid := nullif(p ->> 'organizationId', '')::uuid;
  scope_key text := coalesce(p ->> 'organizationId', 'team');
  prev timestamptz;
  msgs jsonb;
begin
  if nullif(p ->> 'organizationId', '') is null then scope_key := 'team'; end if;
  if org is not null and not exists (select 1 from portal.organizations where id = org) then
    raise exception 'portal:not_found';
  end if;
  select last_read_at into prev from portal.team_reads where admin_id = me and scope = scope_key;

  select coalesce(jsonb_agg(s.x order by s.at), '[]'::jsonb) into msgs from (
    select jsonb_build_object(
             'id', m.id, 'body', m.body, 'createdAt', m.created_at,
             'authorRole', coalesce(a.role, 'owner'), 'authorEmail', a.email,
             'mine', m.author_admin_id = me,
             'mentionsMe', me = any (m.mentions)) as x,
           m.created_at as at
      from portal.team_messages m
      join portal.admins a on a.id = m.author_admin_id
     where m.organization_id is not distinct from org
     order by m.created_at desc
     limit 200
  ) s;

  insert into portal.team_reads (admin_id, scope, last_read_at)
  values (me, scope_key, portal.p_now(p))
  on conflict (admin_id, scope) do update set last_read_at = excluded.last_read_at;

  return jsonb_build_object('messages', msgs, 'previousReadAt', prev);
end;
$$;

-- Post a message. "@owner", "@assistant" or "@<start of an email>" mentions that person.
create function portal.team_post(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  org uuid := nullif(p ->> 'organizationId', '')::uuid;
  text_body text := trim(coalesce(p ->> 'body', ''));
  found_mentions uuid[];
  new_id uuid;
begin
  if not exists (select 1 from portal.admins where id = me and active) then
    raise exception 'portal:forbidden';
  end if;
  if length(text_body) = 0 or length(text_body) > 4000 then
    raise exception 'portal:invalid_input';
  end if;
  if org is not null and not exists (select 1 from portal.organizations where id = org) then
    raise exception 'portal:not_found';
  end if;

  select coalesce(array_agg(a.id), '{}') into found_mentions
    from portal.admins a
   where a.active and a.id <> me
     and (lower(text_body) ~ ('(^|\s)@' || coalesce(a.role, 'owner') || '([^a-z0-9]|$)')
          or lower(text_body) ~ ('(^|\s)@' || regexp_replace(split_part(a.email, '@', 1), '([^a-z0-9])', '\\\1', 'g') || '([^a-z0-9]|$)'));

  insert into portal.team_messages (organization_id, author_admin_id, body, mentions, created_at)
  values (org, me, text_body, found_mentions, portal.p_now(p))
  returning id into new_id;

  -- Writing counts as having read everything up to now.
  insert into portal.team_reads (admin_id, scope, last_read_at)
  values (me, coalesce(org::text, 'team'), portal.p_now(p))
  on conflict (admin_id, scope) do update set last_read_at = excluded.last_read_at;

  return jsonb_build_object('id', new_id);
end;
$$;

-- Unread counts for the menu and the Messages page.
create function portal.team_summary(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with me as (select (p ->> 'adminId')::uuid as id),
  unread as (
    select m.organization_id, m.id, (select id from me) = any (m.mentions) as mentioned
      from portal.team_messages m
     where m.author_admin_id <> (select id from me)
       and m.created_at > coalesce(
         (select r.last_read_at from portal.team_reads r
           where r.admin_id = (select id from me) and r.scope = coalesce(m.organization_id::text, 'team')),
         '-infinity'::timestamptz)
  )
  select jsonb_build_object(
    'teamUnread', (select count(*) from unread where organization_id is null),
    'mentionsUnread', (select count(*) from unread where mentioned),
    'totalUnread', (select count(*) from unread),
    'records', coalesce((
      select jsonb_agg(jsonb_build_object('organizationId', o.id, 'organizationName', o.name, 'unread', u.n) order by o.name)
        from (select organization_id, count(*) as n from unread where organization_id is not null group by 1) u
        join portal.organizations o on o.id = u.organization_id
    ), '[]'::jsonb),
    'staff', coalesce((
      select jsonb_agg(distinct coalesce(a.role, 'owner')) from portal.admins a where a.active and a.id <> (select id from me)
    ), '[]'::jsonb)
  );
$$;

-- Who should get an alert email now: unread for 10+ minutes and not yet alerted.
-- Marks them as alerted, so each message triggers at most one email per person.
create function portal.team_pending_alerts(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  cutoff timestamptz := portal.p_now(p) - interval '10 minutes';
  result jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('adminId', r.admin_id, 'email', r.email, 'count', r.n, 'mentioned', r.mentioned)), '[]'::jsonb)
    into result
    from (
      select a.id as admin_id, a.email, count(*) as n, bool_or(a.id = any (m.mentions)) as mentioned
        from portal.admins a
        join portal.team_messages m on m.author_admin_id <> a.id
        left join portal.team_alerts t on t.admin_id = a.id
       where a.active
         and m.created_at <= cutoff
         and m.created_at > coalesce(t.alerted_through, '-infinity'::timestamptz)
         and m.created_at > coalesce(
           (select r2.last_read_at from portal.team_reads r2 where r2.admin_id = a.id and r2.scope = coalesce(m.organization_id::text, 'team')),
           '-infinity'::timestamptz)
       group by a.id, a.email
    ) r;

  insert into portal.team_alerts (admin_id, alerted_through)
  select a.id, cutoff from portal.admins a where a.active
  on conflict (admin_id) do update set alerted_through = excluded.alerted_through;

  return result;
end;
$$;

-- ======================================================================= grants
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
