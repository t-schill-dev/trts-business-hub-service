-- Messages channels: the team chat becomes several topic channels. The chat
-- that exists today becomes the first channel, "General", with all its messages
-- and everyone's read marks kept as they are. Comments on a contact's record
-- are not channels and stay as they were. Staff only; clients never reach this.
-- The owner creates, renames and archives channels; the owner and the assistant
-- both read and post in every channel.

create table portal.team_channels (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 40),
  is_general boolean not null default false,
  created_at timestamptz not null default now(),
  archived_at timestamptz
);
-- Two open channels cannot share a name (capital letters do not matter).
create unique index team_channels_name_idx on portal.team_channels (lower(name)) where archived_at is null;
-- There is exactly one General.
create unique index team_channels_general_idx on portal.team_channels (is_general) where is_general;
alter table portal.team_channels enable row level security;

insert into portal.team_channels (name, is_general) values ('General', true);

alter table portal.team_messages add column channel_id uuid references portal.team_channels (id);
update portal.team_messages
   set channel_id = (select id from portal.team_channels where is_general)
 where organization_id is null;
-- A message is either a comment on a contact or a post in a channel, never both.
alter table portal.team_messages add constraint team_messages_where_check
  check ((organization_id is null) <> (channel_id is null));
create index team_messages_channel_idx on portal.team_messages (channel_id, created_at);

-- The key used in team_reads: General keeps 'team' so existing read marks still count.
create function portal.team_scope(org uuid, channel uuid) returns text
language sql
stable
set search_path = ''
as $$
  select coalesce(
    org::text,
    case when (select c.is_general from portal.team_channels c where c.id = channel) then 'team' else channel::text end
  );
$$;

-- Messages in one conversation: a contact's comments (organizationId) or a
-- channel (channelId, General when none is given). Oldest first, last 200.
create or replace function portal.team_list(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  org uuid := nullif(p ->> 'organizationId', '')::uuid;
  chan uuid := nullif(p ->> 'channelId', '')::uuid;
  scope_key text;
  prev timestamptz;
  msgs jsonb;
begin
  if org is not null then
    if not exists (select 1 from portal.organizations where id = org) then
      raise exception 'portal:not_found';
    end if;
    chan := null;
  else
    if chan is null then
      select id into chan from portal.team_channels where is_general;
    elsif not exists (select 1 from portal.team_channels where id = chan) then
      raise exception 'portal:not_found';
    end if;
  end if;
  scope_key := portal.team_scope(org, chan);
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
       and m.channel_id is not distinct from chan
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
create or replace function portal.team_post(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  org uuid := nullif(p ->> 'organizationId', '')::uuid;
  chan uuid := nullif(p ->> 'channelId', '')::uuid;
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
  if org is not null then
    if not exists (select 1 from portal.organizations where id = org) then
      raise exception 'portal:not_found';
    end if;
    chan := null;
  else
    if chan is null then
      select id into chan from portal.team_channels where is_general;
    elsif not exists (select 1 from portal.team_channels where id = chan and archived_at is null) then
      raise exception 'portal:not_found';
    end if;
  end if;

  select coalesce(array_agg(a.id), '{}') into found_mentions
    from portal.admins a
   where a.active and a.id <> me
     and (lower(text_body) ~ ('(^|\s)@' || coalesce(a.role, 'owner') || '([^a-z0-9]|$)')
          or lower(text_body) ~ ('(^|\s)@' || regexp_replace(split_part(a.email, '@', 1), '([^a-z0-9])', '\\\1', 'g') || '([^a-z0-9]|$)'));

  insert into portal.team_messages (organization_id, channel_id, author_admin_id, body, mentions, created_at)
  values (org, chan, me, text_body, found_mentions, portal.p_now(p))
  returning id into new_id;

  -- Writing counts as having read everything up to now.
  insert into portal.team_reads (admin_id, scope, last_read_at)
  values (me, portal.team_scope(org, chan), portal.p_now(p))
  on conflict (admin_id, scope) do update set last_read_at = excluded.last_read_at;

  return jsonb_build_object('id', new_id);
end;
$$;

-- Unread counts for the menu and the Messages page, now with one line per channel.
-- Messages in archived channels are not counted.
create or replace function portal.team_summary(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with me as (select (p ->> 'adminId')::uuid as id),
  unread as (
    select m.organization_id, m.channel_id, m.id, (select id from me) = any (m.mentions) as mentioned
      from portal.team_messages m
      left join portal.team_channels c on c.id = m.channel_id
     where m.author_admin_id <> (select id from me)
       and (m.organization_id is not null or c.archived_at is null)
       and m.created_at > coalesce(
         (select r.last_read_at from portal.team_reads r
           where r.admin_id = (select id from me) and r.scope = portal.team_scope(m.organization_id, m.channel_id)),
         '-infinity'::timestamptz)
  )
  select jsonb_build_object(
    'teamUnread', (select count(*) from unread where organization_id is null),
    'mentionsUnread', (select count(*) from unread where mentioned),
    'totalUnread', (select count(*) from unread),
    'channels', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', c.id, 'name', c.name, 'isGeneral', c.is_general,
               'unread', (select count(*) from unread u where u.channel_id = c.id),
               'mentions', (select count(*) from unread u where u.channel_id = c.id and u.mentioned))
             order by c.is_general desc, lower(c.name))
        from portal.team_channels c where c.archived_at is null
    ), '[]'::jsonb),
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
create or replace function portal.team_pending_alerts(p jsonb) returns jsonb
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
        left join portal.team_channels c on c.id = m.channel_id
        left join portal.team_alerts t on t.admin_id = a.id
       where a.active
         and (m.organization_id is not null or c.archived_at is null)
         and m.created_at <= cutoff
         and m.created_at > coalesce(t.alerted_through, '-infinity'::timestamptz)
         and m.created_at > coalesce(
           (select r2.last_read_at from portal.team_reads r2
             where r2.admin_id = a.id and r2.scope = portal.team_scope(m.organization_id, m.channel_id)),
           '-infinity'::timestamptz)
       group by a.id, a.email
    ) r;

  insert into portal.team_alerts (admin_id, alerted_through)
  select a.id, cutoff from portal.admins a where a.active
  on conflict (admin_id) do update set alerted_through = excluded.alerted_through;

  return result;
end;
$$;

-- Make a channel (owner only). The name is trimmed; names are unique among open channels.
create function portal.team_channel_create(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  clean text := trim(coalesce(p ->> 'name', ''));
  new_id uuid;
begin
  perform portal.require_owner(me);
  if length(clean) not between 1 and 40 then raise exception 'portal:invalid_input'; end if;
  if exists (select 1 from portal.team_channels where lower(name) = lower(clean) and archived_at is null) then
    raise exception 'portal:channel_exists';
  end if;
  insert into portal.team_channels (name, created_at) values (clean, portal.p_now(p)) returning id into new_id;
  return jsonb_build_object('id', new_id);
end;
$$;

-- Rename a channel (owner only). General can be renamed too.
create function portal.team_channel_rename(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  chan uuid := (p ->> 'channelId')::uuid;
  clean text := trim(coalesce(p ->> 'name', ''));
begin
  perform portal.require_owner(me);
  if length(clean) not between 1 and 40 then raise exception 'portal:invalid_input'; end if;
  if not exists (select 1 from portal.team_channels where id = chan and archived_at is null) then
    raise exception 'portal:not_found';
  end if;
  if exists (select 1 from portal.team_channels where lower(name) = lower(clean) and archived_at is null and id <> chan) then
    raise exception 'portal:channel_exists';
  end if;
  update portal.team_channels set name = clean where id = chan;
  return jsonb_build_object('ok', true);
end;
$$;

-- Archive a channel (owner only). Its messages are kept; it leaves the list and stops counting as unread.
-- General cannot be archived.
create function portal.team_channel_archive(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  chan uuid := (p ->> 'channelId')::uuid;
  general boolean;
begin
  perform portal.require_owner(me);
  select is_general into general from portal.team_channels where id = chan and archived_at is null;
  if general is null then raise exception 'portal:not_found'; end if;
  if general then raise exception 'portal:forbidden'; end if;
  update portal.team_channels set archived_at = portal.p_now(p) where id = chan;
  return jsonb_build_object('ok', true);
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
