-- Emoji reactions on team messages (channels and comments on contacts). Staff
-- only: the owner and the assistant can both react. One person can add each
-- emoji to a message once; pressing it again takes it off. Reactions do not
-- count as unread and are kept when a channel is archived.

create table portal.team_reactions (
  message_id uuid not null references portal.team_messages (id) on delete cascade,
  admin_id uuid not null references portal.admins (id),
  emoji text not null check (emoji in ('👍', '💙', '😂', '🎉', '👀', '✅')),
  created_at timestamptz not null default now(),
  primary key (message_id, admin_id, emoji)
);
alter table portal.team_reactions enable row level security;

-- Add the reaction, or take it off if this person already added it.
create function portal.team_react(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  msg uuid := (p ->> 'messageId')::uuid;
  e text := p ->> 'emoji';
  removed integer;
begin
  if not exists (select 1 from portal.admins where id = me and active) then
    raise exception 'portal:forbidden';
  end if;
  if not exists (select 1 from portal.team_messages where id = msg) then
    raise exception 'portal:not_found';
  end if;
  delete from portal.team_reactions where message_id = msg and admin_id = me and emoji = e;
  get diagnostics removed = row_count;
  if removed > 0 then
    return jsonb_build_object('reacted', false);
  end if;
  insert into portal.team_reactions (message_id, admin_id, emoji, created_at) values (msg, me, e, portal.p_now(p));
  return jsonb_build_object('reacted', true);
end;
$$;

-- team_list again, now with the reactions on each message.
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
             'mentionsMe', me = any (m.mentions),
             'reactions', coalesce((
               select jsonb_agg(jsonb_build_object(
                        'emoji', g.emoji, 'count', g.n, 'mine', g.mine, 'by', g.roles) order by g.first_at, g.emoji)
                 from (
                   select r.emoji, count(*) as n, bool_or(r.admin_id = me) as mine,
                          jsonb_agg(coalesce(ra.role, 'owner') order by r.created_at) as roles,
                          min(r.created_at) as first_at
                     from portal.team_reactions r join portal.admins ra on ra.id = r.admin_id
                    where r.message_id = m.id group by r.emoji
                 ) g
             ), '[]'::jsonb)) as x,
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
