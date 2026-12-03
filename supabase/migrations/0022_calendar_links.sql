-- Hub calendar read-in (plan step 1b). Each staff member links their own
-- calendars by a private iCal link (webcal/https). The API reads the feed
-- read-only; the link is a secret, so it is never returned to the browser
-- (only calendar_link_list, which leaves it out, is used by the screens).
-- Cal.com bookings are read from portal.crm_bookings (migration 0015).

create table portal.calendar_links (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references portal.admins (id) on delete cascade,
  feed_url text not null check (length(feed_url) between 20 and 2000 and feed_url like 'https://%'),
  name text not null default 'Calendar' check (length(name) between 1 and 200),
  shown boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (admin_id, feed_url)
);
create index calendar_links_admin_idx on portal.calendar_links (admin_id);
create trigger calendar_links_touch before update on portal.calendar_links
  for each row execute function portal.touch_updated_at();
alter table portal.calendar_links enable row level security;

-- Up to 12 links per person (a generous limit for one person's calendars).
create function portal.calendar_link_add(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_admin uuid := (p ->> 'adminId')::uuid;
  v_url text := trim(coalesce(p ->> 'feedUrl', ''));
  v_name text := left(nullif(trim(coalesce(p ->> 'name', '')), ''), 200);
  row portal.calendar_links;
begin
  if v_admin is null or v_url = '' then raise exception 'portal:invalid_input'; end if;
  if not exists (select 1 from portal.admins a where a.id = v_admin) then
    raise exception 'portal:forbidden';
  end if;
  if (select count(*) from portal.calendar_links l where l.admin_id = v_admin) >= 12 then
    raise exception 'portal:calendar_limit';
  end if;
  if exists (select 1 from portal.calendar_links l where l.admin_id = v_admin and l.feed_url = v_url) then
    raise exception 'portal:calendar_exists';
  end if;
  insert into portal.calendar_links (admin_id, feed_url, name)
  values (v_admin, v_url, coalesce(v_name, 'Calendar'))
  returning * into row;
  return jsonb_build_object('id', row.id, 'name', row.name, 'shown', row.shown);
end;
$$;

create function portal.calendar_link_list(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('links', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', l.id, 'name', l.name, 'shown', l.shown, 'createdAt', l.created_at
    ) order by l.created_at)
      from portal.calendar_links l
     where l.admin_id = (p ->> 'adminId')::uuid
  ), '[]'::jsonb));
$$;

-- Rename or tick a calendar on or off. Only the person's own links change.
create function portal.calendar_link_update(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  row portal.calendar_links;
begin
  update portal.calendar_links l
     set shown = coalesce((p ->> 'shown')::boolean, l.shown),
         name = coalesce(left(nullif(trim(coalesce(p ->> 'name', '')), ''), 200), l.name)
   where l.id = (p ->> 'id')::uuid and l.admin_id = (p ->> 'adminId')::uuid
  returning * into row;
  if not found then raise exception 'portal:not_found'; end if;
  return jsonb_build_object('id', row.id, 'name', row.name, 'shown', row.shown);
end;
$$;

create function portal.calendar_link_remove(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  delete from portal.calendar_links l
   where l.id = (p ->> 'id')::uuid and l.admin_id = (p ->> 'adminId')::uuid;
  if not found then raise exception 'portal:not_found'; end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Server only: the feed links of one person, with the secret link itself.
-- The API fetches these and never sends the link back out.
create function portal.calendar_feed_links(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('links', coalesce((
    select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'shown', l.shown, 'feedUrl', l.feed_url)
                     order by l.created_at)
      from portal.calendar_links l
     where l.admin_id = (p ->> 'adminId')::uuid
  ), '[]'::jsonb));
$$;

-- Booked Cal.com calls that overlap the window (same for all staff).
create function portal.calendar_bookings(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('bookings', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', b.uid, 'title', b.title, 'startsAt', b.starts_at, 'endsAt', b.ends_at
    ) order by b.starts_at)
      from portal.crm_bookings b
     where b.status = 'booked'
       and b.starts_at < (p ->> 'to')::timestamptz
       and coalesce(b.ends_at, b.starts_at) > (p ->> 'from')::timestamptz
  ), '[]'::jsonb));
$$;

-- ======================================================================= grants
-- Same rule as the earlier migrations: only the API (service role) may run these.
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
