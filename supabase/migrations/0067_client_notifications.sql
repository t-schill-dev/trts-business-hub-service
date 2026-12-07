-- Client notifications: Notifications becomes one running list of what clients wrote (project Messages, steps,
-- deliverable rounds, requirements), newest first. Each staff member marks their own copy read or unread and
-- deletes items from their own list; the client's comment itself is never touched. Team messages no longer go
-- here (they stay in Messages), so the team notifications table, trigger and functions from 0066 are removed.
-- No trigger and no copy of any comment: the list is read from the existing comments, and only a person's
-- read or deleted mark is stored. Items from the last 60 days. Anything older than a person's existing
-- "seen up to" time for that client counts as read, so nothing old shows up as new.

drop trigger if exists team_messages_notify on portal.team_messages;
drop function if exists portal.team_notify_on_message();
drop function if exists portal.team_notifications_list(jsonb);
drop function if exists portal.team_notifications_mark(jsonb);
drop function if exists portal.team_notifications_delete(jsonb);
drop table if exists portal.team_notifications;

create table portal.client_item_states (
  admin_id uuid not null references portal.admins (id),
  comment_id uuid not null,
  is_read boolean not null default true,
  is_deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (admin_id, comment_id)
);
alter table portal.client_item_states enable row level security;

create function portal.admin_client_items(p jsonb) returns jsonb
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
    with items as (
      select x.id, x.organization_id, x.area, x.context, x.body, x.created_at, x.author_name, o.name as org_name,
             coalesce(st.is_read, x.created_at <= coalesce(r.seen_at, '-infinity'::timestamptz)) as is_read
        from portal.inbox_comments() x
        join portal.organizations o on o.id = x.organization_id
        left join portal.client_item_states st on st.admin_id = me and st.comment_id = x.id
        left join portal.client_inbox_reads r on r.admin_id = me and r.organization_id = x.organization_id
       where x.from_client
         and x.created_at > at_time - interval '60 days'
         and not coalesce(st.is_deleted, false)
    )
    select jsonb_build_object(
      'unread', (select count(*) from items where not is_read),
      'items', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'id', s.id, 'organizationId', s.organization_id, 'organizationName', s.org_name,
                 'area', s.area, 'context', s.context, 'authorName', s.author_name,
                 'preview', left(regexp_replace(s.body, '\s+', ' ', 'g'), 160),
                 'createdAt', s.created_at, 'read', s.is_read,
                 'link', '/admin/contacts/' || s.organization_id::text || '/portal') order by s.created_at desc, s.id)
          from (select * from items order by created_at desc, id limit 200) s), '[]'::jsonb)));
end;
$$;

-- Mark read or unread: the ids given, or every item on my list when ids is empty.
create function portal.admin_client_items_mark(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  at_time timestamptz := portal.p_now(p);
  ids uuid[] := coalesce(array(select jsonb_array_elements_text(p -> 'ids')::uuid), '{}');
  want_read boolean := (p ->> 'read')::boolean;
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  insert into portal.client_item_states (admin_id, comment_id, is_read, is_deleted, updated_at)
  select me, x.id, want_read, false, at_time
    from portal.inbox_comments() x
   where x.from_client
     and x.created_at > at_time - interval '60 days'
     and (cardinality(ids) = 0 or x.id = any (ids))
  on conflict (admin_id, comment_id) do update
    set is_read = excluded.is_read, updated_at = excluded.updated_at
    where not portal.client_item_states.is_deleted;
  return jsonb_build_object('ok', true);
end;
$$;

-- Delete from my list. The client's comment stays where it was written.
create function portal.admin_client_items_delete(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  at_time timestamptz := portal.p_now(p);
  ids uuid[] := coalesce(array(select jsonb_array_elements_text(p -> 'ids')::uuid), '{}');
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  if cardinality(ids) = 0 then perform portal.err('invalid_input'); end if;
  insert into portal.client_item_states (admin_id, comment_id, is_read, is_deleted, updated_at)
  select me, x.id, true, true, at_time
    from portal.inbox_comments() x
   where x.from_client and x.id = any (ids)
  on conflict (admin_id, comment_id) do update set is_read = true, is_deleted = true, updated_at = excluded.updated_at;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---------------------------------------------------------------- grants (last, as in every migration)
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
