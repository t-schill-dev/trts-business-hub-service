-- CRM: Cal.com bookings. A booked call finds or creates the contact, lands on
-- the timeline, moves an early-stage deal to "Meeting scheduled", and shows on
-- Today. Reschedules and cancellations update the same booking. Written only by
-- the signed Cal.com webhook, through the API (service role).

create table portal.crm_bookings (
  uid text primary key check (length(uid) between 1 and 200),
  organization_id uuid not null references portal.organizations (id),
  title text not null check (length(title) <= 300),
  starts_at timestamptz not null,
  ends_at timestamptz,
  status text not null default 'booked' check (status in ('booked', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index crm_bookings_org_idx on portal.crm_bookings (organization_id);
create index crm_bookings_start_idx on portal.crm_bookings (starts_at) where status = 'booked';
create trigger crm_bookings_touch before update on portal.crm_bookings
  for each row execute function portal.touch_updated_at();
alter table portal.crm_bookings enable row level security;

alter table portal.crm_timeline drop constraint crm_timeline_kind_check;
alter table portal.crm_timeline add constraint crm_timeline_kind_check
  check (kind in ('note', 'call', 'email', 'lead_created', 'stage_change', 'invited', 'booking'));

-- One Cal.com event. Input: event (BOOKING_CREATED, BOOKING_RESCHEDULED or
-- BOOKING_CANCELLED), uid, rescheduleUid, title, startsAt, endsAt, attendeeName,
-- attendeeEmail, notes, source. Returns whether anything changed.
create function portal.crm_calcom_event(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  ev text := p ->> 'event';
  b_uid text := p ->> 'uid';
  v_email text := lower(trim(coalesce(p ->> 'attendeeEmail', '')));
  v_name text := trim(coalesce(p ->> 'attendeeName', ''));
  org_id uuid;
  deal portal.crm_deals;
  existing portal.crm_bookings;
  new_status text := case when ev = 'BOOKING_CANCELLED' then 'cancelled' else 'booked' end;
  starts timestamptz := (p ->> 'startsAt')::timestamptz;
  created_lead boolean := false;
  when_text text;
  note_text text := nullif(left(trim(coalesce(p ->> 'notes', '')), 3900), '');
begin
  if ev not in ('BOOKING_CREATED', 'BOOKING_RESCHEDULED', 'BOOKING_CANCELLED')
     or b_uid is null or starts is null or v_email = '' then
    raise exception 'portal:invalid_input';
  end if;

  select * into existing from portal.crm_bookings where uid = b_uid;
  if found and existing.status = new_status and existing.starts_at = starts then
    return jsonb_build_object('stored', false);
  end if;

  -- Who is it? A contact or a portal person with this email, else a new lead.
  select c.organization_id into org_id from portal.crm_contacts c
   where c.email = v_email order by c.created_at limit 1;
  if org_id is null then
    select x.organization_id into org_id from portal.people x where x.email = v_email limit 1;
  end if;
  if org_id is null then
    if length(v_name) = 0 then v_name := split_part(v_email, '@', 1); end if;
    insert into portal.organizations (name, lifecycle, source)
    values (left(v_name, 200), 'lead', nullif(left(trim(coalesce(p ->> 'source', '')), 60), ''))
    returning id into org_id;
    insert into portal.crm_contacts (organization_id, name, email, is_main)
    values (org_id, left(coalesce(nullif(v_name, ''), v_email), 200), v_email, true);
    insert into portal.crm_deals (organization_id, title, need)
    values (org_id, left(v_name, 200), note_text)
    returning * into deal;
    insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage) values (deal.id, null, 'to_contact');
    insert into portal.crm_timeline (organization_id, kind, title) values (org_id, 'lead_created', 'Lead created from a Cal.com booking');
    created_lead := true;
  end if;

  insert into portal.crm_bookings (uid, organization_id, title, starts_at, ends_at, status)
  values (b_uid, org_id, left(coalesce(p ->> 'title', 'Call'), 300), starts, (p ->> 'endsAt')::timestamptz, new_status)
  on conflict (uid) do update
    set organization_id = excluded.organization_id, title = excluded.title, starts_at = excluded.starts_at,
        ends_at = excluded.ends_at, status = excluded.status;

  -- A reschedule replaces the old booking.
  if nullif(p ->> 'rescheduleUid', '') is not null and (p ->> 'rescheduleUid') <> b_uid then
    update portal.crm_bookings set status = 'cancelled' where uid = p ->> 'rescheduleUid';
  end if;

  when_text := to_char(starts at time zone 'America/New_York', 'Dy Mon FMDD, FMHH12:MI AM') || ' Eastern';
  insert into portal.crm_timeline (organization_id, kind, title, body)
  values (org_id, 'booking',
    case ev when 'BOOKING_CANCELLED' then 'Call cancelled: ' when 'BOOKING_RESCHEDULED' then 'Call rescheduled: ' else 'Call booked: ' end || when_text,
    case when ev = 'BOOKING_CANCELLED' then null else note_text end);

  -- An early-stage open deal moves to Meeting scheduled.
  if ev <> 'BOOKING_CANCELLED' then
    for deal in
      select * from portal.crm_deals
       where organization_id = org_id and stage in ('to_contact', 'contacted')
       order by created_at limit 1
    loop
      update portal.crm_deals set stage = 'meeting_scheduled' where id = deal.id;
      insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage)
      values (deal.id, deal.stage, 'meeting_scheduled');
    end loop;
  end if;

  perform portal.log_activity(org_id, null, 'calcom_' || lower(replace(ev, 'BOOKING_', '')), 'organization', org_id);
  return jsonb_build_object('stored', true, 'organizationId', org_id, 'createdLead', created_lead);
end;
$$;

-- Tracked links, so a booking's source can be turned into the link's name.
create function portal.crm_link_labels(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('slug', slug, 'label', label)), '[]'::jsonb) from portal.crm_links;
$$;

-- Today now also lists booked calls (the screen picks out today's).
create or replace function portal.crm_today(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'tasks', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.id, 'title', t.title, 'dueOn', t.due_on, 'done', t.done_at is not null,
        'organizationId', o.id, 'organizationName', o.name)
        order by (t.done_at is not null), t.due_on nulls last, t.created_at)
      from portal.crm_tasks t
      left join portal.organizations o on o.id = t.organization_id
      where t.done_at is null or t.done_at > portal.p_now(p) - interval '1 day'
    ), '[]'::jsonb),
    'followUps', coalesce((
      select jsonb_agg(jsonb_build_object(
        'dealId', d.id, 'organizationId', o.id, 'organizationName', o.name,
        'stage', d.stage, 'followUpOn', d.follow_up_on, 'nextStep', d.next_step)
        order by d.follow_up_on, d.created_at)
      from portal.crm_deals d
      join portal.organizations o on o.id = d.organization_id
      where d.follow_up_on is not null and d.stage not in ('won', 'lost')
    ), '[]'::jsonb),
    'calls', coalesce((
      select jsonb_agg(jsonb_build_object(
        'uid', k.uid, 'title', k.title, 'startsAt', k.starts_at,
        'organizationId', o.id, 'organizationName', o.name)
        order by k.starts_at)
      from portal.crm_bookings k
      join portal.organizations o on o.id = k.organization_id
      where k.status = 'booked'
        and k.starts_at between portal.p_now(p) - interval '12 hours' and portal.p_now(p) + interval '7 days'
    ), '[]'::jsonb)
  );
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
