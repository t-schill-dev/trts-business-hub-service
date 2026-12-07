-- Team notifications: a staff-only list under Clients. One row per person and event,
-- written when a team message is posted in a channel or a comment is written on a
-- contact's record (everyone active except the author gets one). Each person marks
-- their own rows read or unread and deletes them; deleting a row never touches the
-- message itself. Starts empty: earlier messages are not copied in.
-- Staff only, owner and assistant alike. Clients never reach this table.

create table portal.team_notifications (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references portal.admins (id),
  message_id uuid not null references portal.team_messages (id),
  kind text not null check (kind in ('message', 'comment')),
  mentioned boolean not null default false,
  title text not null check (length(title) between 1 and 200),
  preview text not null default '' check (length(preview) <= 160),
  -- a path inside the portal, never a full address
  link text not null check (link ~ '^/' and length(link) <= 200),
  created_at timestamptz not null default now(),
  read_at timestamptz,
  constraint team_notifications_once unique (admin_id, message_id)
);
create index team_notifications_admin_idx on portal.team_notifications (admin_id, created_at desc);
alter table portal.team_notifications enable row level security;

create function portal.team_notify_on_message() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  who text;
  where_ text;
  ttl text;
  lnk text;
  k text;
begin
  select coalesce(a.role, 'owner') into who from portal.admins a where a.id = new.author_admin_id;
  if new.organization_id is not null then
    k := 'comment';
    select o.name into where_ from portal.organizations o where o.id = new.organization_id;
    ttl := 'Comment on ' || coalesce(where_, 'a contact') || ' from ' || coalesce(who, 'a teammate');
    lnk := '/admin/contacts/' || new.organization_id::text;
  else
    k := 'message';
    select c.name into where_ from portal.team_channels c where c.id = new.channel_id;
    ttl := 'New message in #' || coalesce(where_, 'General') || ' from ' || coalesce(who, 'a teammate');
    lnk := '/admin/messages?channel=' || coalesce(new.channel_id::text, '');
  end if;
  insert into portal.team_notifications (admin_id, message_id, kind, mentioned, title, preview, link, created_at)
  select a.id, new.id, k, a.id = any (new.mentions), left(ttl, 200), left(regexp_replace(new.body, '\s+', ' ', 'g'), 160), lnk, new.created_at
    from portal.admins a
   where a.active and a.id <> new.author_admin_id
  on conflict (admin_id, message_id) do nothing;
  return new;
end;
$$;

create trigger team_messages_notify
  after insert on portal.team_messages
  for each row execute function portal.team_notify_on_message();

-- The list (newest first, last 200) and the unread count for the menu badge.
create function portal.team_notifications_list(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
begin
  if not exists (select 1 from portal.admins where id = me and active) then
    raise exception 'portal:forbidden';
  end if;
  return jsonb_build_object(
    'unread', (select count(*) from portal.team_notifications n where n.admin_id = me and n.read_at is null),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', s.id, 'kind', s.kind, 'mentioned', s.mentioned, 'title', s.title,
               'preview', s.preview, 'link', s.link, 'createdAt', s.created_at, 'read', s.read_at is not null)
             order by s.created_at desc)
        from (select * from portal.team_notifications n where n.admin_id = me order by n.created_at desc limit 200) s
    ), '[]'::jsonb));
end;
$$;

-- Mark read or unread: the ids given, or every one of mine when ids is empty.
create function portal.team_notifications_mark(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  ids uuid[] := coalesce(array(select jsonb_array_elements_text(p -> 'ids')::uuid), '{}');
  mark_read boolean := (p ->> 'read')::boolean;
begin
  if not exists (select 1 from portal.admins where id = me and active) then
    raise exception 'portal:forbidden';
  end if;
  update portal.team_notifications n
     set read_at = case when mark_read then coalesce(n.read_at, portal.p_now(p)) else null end
   where n.admin_id = me and (cardinality(ids) = 0 or n.id = any (ids));
  return jsonb_build_object('ok', true);
end;
$$;

-- Delete the ids given (only mine). The messages stay.
create function portal.team_notifications_delete(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  ids uuid[] := coalesce(array(select jsonb_array_elements_text(p -> 'ids')::uuid), '{}');
begin
  if not exists (select 1 from portal.admins where id = me and active) then
    raise exception 'portal:forbidden';
  end if;
  if cardinality(ids) = 0 then
    raise exception 'portal:invalid_input';
  end if;
  delete from portal.team_notifications n where n.admin_id = me and n.id = any (ids);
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
