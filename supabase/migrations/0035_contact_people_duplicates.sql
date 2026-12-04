-- Contacts: people under the organization, duplicate check, edit the organization.
-- DRAFT until the owner replies "apply 35". Nothing here runs before then.
--  - organizations.possible_duplicate_of: set (never merged) when a lead that arrives by itself
--    (website form, Cal.com) has no exact email match but matches another record by organization
--    name (ignoring Inc, LLC and similar) or by work-email domain. Shown as "Possible duplicate".
--  - crm_org_key / crm_email_domain: the two matching rules. Free mail domains (gmail.com and
--    similar) never count as a domain match.
--  - crm_find_duplicates: used by crm_create_lead. Returns each matching record with the reasons.
--  - crm_create_lead: now returns {created:false, duplicates:[...]} and writes nothing when a
--    match is found, unless the call sends force:true ("Create anyway"). On success it returns
--    created:true with the same ids as before.
--  - crm_flag_possible_duplicate, crm_clear_possible_duplicate: set and dismiss the label.
--  - crm_update_organization: edit name, source, tags and next follow-up (owner only). A stage
--    change goes through crm_move_stage on the same deal the pipeline moves, so the two screens
--    always agree.
--  - crm_list_contacts: each organization now lists its people (with a portal-access flag) and
--    the possible-duplicate link. crm_get_contact: each person carries portalAccess.
-- Existing rows change in one way only: the new column starts empty.

alter table portal.organizations add column possible_duplicate_of uuid references portal.organizations (id);

create function portal.crm_org_key(n text) returns text
language sql immutable
set search_path = ''
as $$
  select trim(regexp_replace(
           regexp_replace(
             regexp_replace(' ' || lower(regexp_replace(coalesce(n, ''), '[^a-zA-Z0-9]+', ' ', 'g')) || ' ',
               ' (inc|incorporated|llc|l l c|llp|lp|pllc|ltd|limited|corp|corporation|co|company|the) ', ' ', 'g'),
             ' (inc|incorporated|llc|l l c|llp|lp|pllc|ltd|limited|corp|corporation|co|company|the) ', ' ', 'g'),
           '\s+', ' ', 'g'));
$$;

create function portal.crm_email_domain(e text) returns text
language sql immutable
set search_path = ''
as $$
  select case
    when e is null or position('@' in e) = 0 then null
    when lower(split_part(e, '@', 2)) in ('gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.de', 'ymail.com',
      'hotmail.com', 'outlook.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com',
      'proton.me', 'protonmail.com', 'gmx.de', 'gmx.com', 'comcast.net', 'verizon.net', 'att.net',
      'sbcglobal.net', 'bellsouth.net', 'mail.com') then null
    else lower(split_part(e, '@', 2))
  end;
$$;

create function portal.crm_find_duplicates(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with input as (
    select nullif(lower(trim(coalesce(p ->> 'email', ''))), '') as email,
           portal.crm_org_key(p ->> 'organizationName') as okey,
           nullif((p ->> 'excludeOrganizationId'), '')::uuid as skip
  ), emails as (
    select organization_id, email from portal.crm_contacts where email is not null
    union select organization_id, email from portal.people
  ), hits as (
    select o.id, o.name, o.lifecycle, 'email' as reason
      from portal.organizations o, input i
     where i.email is not null and o.id is distinct from i.skip
       and exists (select 1 from emails e where e.organization_id = o.id and e.email = i.email)
    union all
    select o.id, o.name, o.lifecycle, 'name'
      from portal.organizations o, input i
     where i.okey <> '' and o.id is distinct from i.skip and portal.crm_org_key(o.name) = i.okey
    union all
    select o.id, o.name, o.lifecycle, 'domain'
      from portal.organizations o, input i
     where portal.crm_email_domain(i.email) is not null and o.id is distinct from i.skip
       and exists (select 1 from emails e where e.organization_id = o.id
                    and portal.crm_email_domain(e.email) = portal.crm_email_domain(i.email))
  )
  select coalesce(jsonb_agg(jsonb_build_object('organizationId', h.id, 'name', h.name,
           'lifecycle', h.lifecycle, 'reasons', h.reasons) order by h.name), '[]'::jsonb)
    from (select id, name, lifecycle, jsonb_agg(distinct reason) as reasons from hits group by id, name, lifecycle) h;
$$;

-- Used only for leads that arrive by themselves. A label, never a merge.
create function portal.crm_flag_possible_duplicate(org_id uuid, v_email text, v_name text) returns void
language plpgsql
set search_path = ''
as $$
declare
  match uuid;
begin
  select (x ->> 'organizationId')::uuid into match
    from jsonb_array_elements(portal.crm_find_duplicates(jsonb_build_object(
           'email', v_email, 'organizationName', v_name, 'excludeOrganizationId', org_id))) x
   order by (x -> 'reasons') ? 'name' desc limit 1;
  if match is not null then
    update portal.organizations set possible_duplicate_of = match where id = org_id;
  end if;
end;
$$;

create function portal.crm_clear_possible_duplicate(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  update portal.organizations set possible_duplicate_of = null where id = (p ->> 'organizationId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

create function portal.crm_update_organization(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org_id uuid := (p ->> 'organizationId')::uuid;
  deal portal.crm_deals;
  new_name text := trim(coalesce(p ->> 'name', ''));
begin
  perform portal.require_owner(admin_id);
  perform 1 from portal.organizations where id = org_id for update;
  if not found then perform portal.err('not_found'); end if;
  if p ? 'name' and (length(new_name) = 0 or length(new_name) > 200) then
    raise exception 'portal:invalid_input';
  end if;

  update portal.organizations set
    name = case when p ? 'name' then new_name else name end,
    source = case when p ? 'source' then nullif(left(trim(coalesce(p ->> 'source', '')), 60), '') else source end,
    tags = case when p ? 'tags' then coalesce(array(select jsonb_array_elements_text(p -> 'tags')), '{}') else tags end
  where id = org_id;

  -- the open deal (or the latest one): same pick as the contacts list
  select * into deal from portal.crm_deals where organization_id = org_id
   order by (stage = 'lost'), created_at desc limit 1;
  if found then
    if p ? 'followUpOn' then
      update portal.crm_deals set follow_up_on = nullif(p ->> 'followUpOn', '')::date where id = deal.id;
    end if;
    if p ? 'stage' and (p ->> 'stage') is distinct from deal.stage then
      perform portal.crm_move_stage(jsonb_build_object('adminId', admin_id, 'dealId', deal.id,
        'stage', p ->> 'stage', 'lostReason', p ->> 'lostReason') || coalesce(jsonb_strip_nulls(jsonb_build_object('now', p -> 'now')), '{}'::jsonb));
    end if;
  end if;

  insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
  values (org_id, 'note', 'Record edited', admin_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- ------------------------------------------------ contacts list and record
create or replace function portal.crm_list_contacts(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'organizationId', o.id, 'name', o.name, 'lifecycle', o.lifecycle, 'tags', to_jsonb(o.tags),
    'source', o.source, 'origin', o.origin, 'contactName', coalesce(c.name, pp.name),
    'stage', d.stage, 'followUpOn', d.follow_up_on,
    'active', o.active,
    'possibleDuplicateOf', o.possible_duplicate_of,
    'people', coalesce((
      select jsonb_agg(jsonb_build_object('name', q.name, 'email', q.email, 'title', q.title,
               'isMain', q.is_main, 'portalAccess', q.portal_access) order by q.is_main desc, q.created_at)
        from (
          select c2.name, c2.email, c2.title, c2.is_main, c2.created_at,
                 exists (select 1 from portal.people pp2 where pp2.organization_id = o.id
                          and pp2.email = c2.email and pp2.active) as portal_access
            from portal.crm_contacts c2 where c2.organization_id = o.id
          union all
          -- people who were added straight to the portal and have no contact row
          select coalesce(nullif(pp3.display_name, ''), pp3.email), pp3.email, null, false, pp3.created_at, true
            from portal.people pp3
           where pp3.organization_id = o.id and pp3.active
             and not exists (select 1 from portal.crm_contacts c3 where c3.organization_id = o.id and c3.email = pp3.email)
        ) q), '[]'::jsonb),
    'emails', coalesce((
      select jsonb_agg(distinct e.email order by e.email) from (
        select x.email from portal.people x where x.organization_id = o.id
        union
        select y.email from portal.crm_contacts y where y.organization_id = o.id and y.email is not null
      ) e), '[]'::jsonb),
    'lastActivityAt', greatest(o.updated_at,
      (select max(t.created_at) from portal.crm_timeline t where t.organization_id = o.id),
      (select max(a.created_at) from portal.activity_log a where a.organization_id = o.id)))
    order by o.name), '[]'::jsonb)
  from portal.organizations o
  left join lateral (
    select x.name from portal.crm_contacts x where x.organization_id = o.id
    order by x.is_main desc, x.created_at limit 1
  ) c on true
  left join lateral (
    select coalesce(nullif(x.display_name, ''), x.email) as name from portal.people x
     where x.organization_id = o.id and x.active
     order by x.created_at limit 1
  ) pp on true
  left join lateral (
    select y.stage, y.follow_up_on from portal.crm_deals y where y.organization_id = o.id
    order by (y.stage = 'lost'), y.created_at desc limit 1
  ) d on true;
$$;

create or replace function portal.crm_get_contact(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  org portal.organizations;
  pr portal.projects;
begin
  select * into org from portal.organizations where id = (p ->> 'organizationId')::uuid;
  if not found then
    return null;
  end if;
  select * into pr from portal.projects x
   where x.organization_id = org.id and x.phase <> 'closed'
   order by x.created_at limit 1;
  return jsonb_build_object(
    'organization', jsonb_build_object(
      'id', org.id, 'name', org.name, 'lifecycle', org.lifecycle, 'source', org.source, 'origin', org.origin,
      'tags', to_jsonb(org.tags), 'createdAt', org.created_at, 'archivedAt', org.archived_at,
      'possibleDuplicateOf', org.possible_duplicate_of,
      'possibleDuplicateName', (select n.name from portal.organizations n where n.id = org.possible_duplicate_of)),
    'contacts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', c.id, 'name', c.name, 'email', c.email, 'title', c.title, 'phone', c.phone, 'isMain', c.is_main,
        'portalAccess', exists (select 1 from portal.people pe where pe.organization_id = org.id
                                 and pe.email = c.email and pe.active))
        order by c.is_main desc, c.created_at)
      from portal.crm_contacts c where c.organization_id = org.id), '[]'::jsonb),
    'deals', coalesce((select jsonb_agg(jsonb_build_object(
        'id', d.id, 'title', d.title, 'need', d.need, 'stage', d.stage, 'nextStep', d.next_step,
        'followUpOn', d.follow_up_on, 'valueEstimate', d.value_estimate, 'wonAt', d.won_at,
        'lostReason', d.lost_reason, 'proposalSentAt', d.proposal_sent_at,
        'proposalUrl', d.proposal_url)
        order by d.created_at desc)
      from portal.crm_deals d where d.organization_id = org.id), '[]'::jsonb),
    'timeline', coalesce((select jsonb_agg(jsonb_build_object(
        'id', t.id, 'kind', t.kind, 'title', t.title, 'body', t.body, 'createdAt', t.created_at)
        order by t.created_at desc, t.id desc)
      from portal.crm_timeline t where t.organization_id = org.id), '[]'::jsonb),
    'portal', case when org.lifecycle = 'lead' then null else jsonb_build_object(
      'status', org.status,
      'projectName', pr.name,
      'phase', pr.phase,
      'stepsDone', (select count(*) from portal.steps s
                     where s.project_id = pr.id and s.status in ('done', 'skipped')),
      'stepsTotal', (select count(*) from portal.steps s where s.project_id = pr.id),
      'waitingOnOwner', (select count(*) from portal.steps s
                          where s.project_id = pr.id and s.status = 'open'
                            and portal.step_state(s) = 'waiting_on_owner'),
      'people', coalesce((select jsonb_agg(jsonb_build_object(
          'name', nullif(x.display_name, ''), 'email', x.email, 'invitedAt', x.invited_at,
          'lastSignInAt', (select max(l.created_at) from portal.sign_in_log l
                            where l.person_id = x.id and l.event = 'signed_in'))
          order by x.created_at)
        from portal.people x where x.organization_id = org.id and x.active), '[]'::jsonb)
    ) end,
    'portalActivity', coalesce((select jsonb_agg(a.j order by a.at desc) from (
        select jsonb_build_object('event', l.event, 'at', l.created_at,
                 'who', coalesce(nullif(pe.display_name, ''), pe.email),
                 'stepTitle', st.title) as j, l.created_at as at
          from portal.activity_log l
          left join portal.people pe on pe.id = coalesce(l.actor_person_id,
                    case when l.target_type = 'person' then l.target_id end)
          left join portal.steps st on l.target_type = 'step' and st.id = l.target_id
         where l.organization_id = org.id and portal.crm_portal_event(l.event)
        union all
        -- each person's first sign-in
        select jsonb_build_object('event', 'first_sign_in', 'at', f.at,
                 'who', coalesce(nullif(pe.display_name, ''), pe.email), 'stepTitle', null), f.at
          from (select l.person_id, min(l.created_at) as at from portal.sign_in_log l
                 where l.organization_id = org.id and l.event = 'signed_in' and l.person_id is not null
                 group by l.person_id) f
          join portal.people pe on pe.id = f.person_id
        order by 2 desc limit 50
      ) a), '[]'::jsonb)
  );
end;
$$;

-- ------------------------------------------------ add a lead: duplicate check
create or replace function portal.crm_create_lead(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org_id uuid;
  deal_id uuid;
  tag_list text[] := coalesce(array(select jsonb_array_elements_text(coalesce(p -> 'tags', '[]'::jsonb))), '{}');
  v_origin text := nullif(p ->> 'origin', '');
  dupes jsonb;
begin
  perform portal.require_owner(admin_id);
  if length(trim(coalesce(p ->> 'organizationName', ''))) = 0
     or length(trim(coalesce(p ->> 'contactName', ''))) = 0
     or (v_origin is not null and v_origin not in ('inbound', 'outbound')) then
    raise exception 'portal:invalid_input';
  end if;

  -- Warn before creating: the same email, a matching organization name, or the same work domain.
  -- 'force' (Create anyway) skips the warning. Nothing is written when a warning is returned.
  if coalesce((p ->> 'force')::boolean, false) is not true then
    dupes := portal.crm_find_duplicates(jsonb_build_object(
      'email', p ->> 'email', 'organizationName', p ->> 'organizationName'));
    if jsonb_array_length(dupes) > 0 then
      return jsonb_build_object('created', false, 'duplicates', dupes);
    end if;
  end if;

  insert into portal.organizations (name, lifecycle, source, tags, origin)
  values (trim(p ->> 'organizationName'), 'lead', nullif(trim(coalesce(p ->> 'source', '')), ''), tag_list, v_origin)
  returning id into org_id;

  insert into portal.crm_contacts (organization_id, name, email, title, phone, is_main)
  values (org_id, trim(p ->> 'contactName'), nullif(lower(trim(coalesce(p ->> 'email', ''))), ''),
          nullif(trim(coalesce(p ->> 'title', '')), ''), nullif(trim(coalesce(p ->> 'phone', '')), ''), true);

  insert into portal.crm_deals (organization_id, title, need, next_step, follow_up_on)
  values (org_id, trim(p ->> 'organizationName'), nullif(trim(coalesce(p ->> 'need', '')), ''),
          nullif(trim(coalesce(p ->> 'nextStep', '')), ''), (p ->> 'followUpOn')::date)
  returning id into deal_id;

  insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by)
  values (deal_id, null, 'to_contact', admin_id);
  insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
  values (org_id, 'lead_created', 'Lead created', admin_id);
  perform portal.log_activity(org_id, admin_id, 'lead_created', 'organization', org_id);

  return jsonb_build_object('created', true, 'organizationId', org_id, 'dealId', deal_id);
end;
$$;

-- ------------------------------------------------ leads that arrive by themselves: label only
create or replace function portal.crm_intake_lead(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_email text := lower(trim(coalesce(p ->> 'email', '')));
  v_name text := trim(coalesce(p ->> 'name', ''));
  v_org text := trim(coalesce(p ->> 'organization', ''));
  v_source text := nullif(left(trim(coalesce(p ->> 'source', '')), 60), '');
  v_message text := nullif(left(trim(coalesce(p ->> 'message', '')), 3900), '');
  v_title text;
  v_stage text;
  v_follow date;
  org_id uuid;
  deal_id uuid;
begin
  if v_email = '' or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(v_name) = 0 then
    raise exception 'portal:invalid_input';
  end if;
  v_title := case v_source when 'price_estimator' then 'Price estimator request' else 'Website form message' end;
  -- A custom proposal request skips the call: it starts as Qualified, proposal due in 3 business days.
  v_stage := case v_source when 'price_estimator' then 'in_conversation' else 'to_contact' end;
  v_follow := case when v_stage = 'in_conversation'
    then portal.add_business_days((now() at time zone 'America/New_York')::date, 3) end;

  select c.organization_id into org_id from portal.crm_contacts c
   where c.email = v_email order by c.created_at limit 1;
  if org_id is null then
    select x.organization_id into org_id from portal.people x where x.email = v_email limit 1;
  end if;

  if org_id is not null then
    insert into portal.crm_timeline (organization_id, kind, title, body)
    values (org_id, 'note', v_title, v_message);
    perform portal.log_activity(org_id, null, 'lead_message', 'organization', org_id);
    return jsonb_build_object('organizationId', org_id, 'created', false);
  end if;

  insert into portal.organizations (name, lifecycle, source, origin)
  values (left(coalesce(nullif(v_org, ''), v_name), 200), 'lead', v_source, 'inbound')
  returning id into org_id;
  insert into portal.crm_contacts (organization_id, name, email, is_main)
  values (org_id, left(v_name, 200), v_email, true);
  perform portal.crm_flag_possible_duplicate(org_id, v_email, left(coalesce(nullif(v_org, ''), v_name), 200));
  insert into portal.crm_deals (organization_id, title, need, stage, follow_up_on, next_step)
  values (org_id, left(coalesce(nullif(v_org, ''), v_name), 200), v_message, v_stage, v_follow,
          case when v_stage = 'in_conversation' then 'Send the proposal' end)
  returning id into deal_id;
  insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage) values (deal_id, null, v_stage);
  insert into portal.crm_timeline (organization_id, kind, title, body)
  values (org_id, 'lead_created', 'Lead created: ' || lower(v_title), v_message);
  perform portal.log_activity(org_id, null, 'lead_created', 'organization', org_id);
  return jsonb_build_object('organizationId', org_id, 'created', true);
end;
$$;

create or replace function portal.crm_calcom_event(p jsonb) returns jsonb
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
    insert into portal.organizations (name, lifecycle, source, origin)
    values (left(v_name, 200), 'lead', nullif(left(trim(coalesce(p ->> 'source', '')), 60), ''), 'inbound')
    returning id into org_id;
    insert into portal.crm_contacts (organization_id, name, email, is_main)
    values (org_id, left(coalesce(nullif(v_name, ''), v_email), 200), v_email, true);
    perform portal.crm_flag_possible_duplicate(org_id, v_email, left(v_name, 200));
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

  -- A New or Contacted deal moves to Call booked.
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

  -- A cancelled call with no other call booked: a Call booked deal goes back to Contacted.
  if ev = 'BOOKING_CANCELLED' and not exists (
       select 1 from portal.crm_bookings x
        where x.organization_id = org_id and x.status = 'booked' and x.starts_at > now()) then
    for deal in
      select * from portal.crm_deals
       where organization_id = org_id and stage = 'meeting_scheduled'
       order by created_at limit 1
    loop
      update portal.crm_deals set stage = 'contacted' where id = deal.id;
      insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage)
      values (deal.id, deal.stage, 'contacted');
      insert into portal.crm_timeline (organization_id, kind, title)
      values (org_id, 'stage_change', 'Stage: Call booked to Contacted (call cancelled)');
    end loop;
  end if;

  perform portal.log_activity(org_id, null, 'calcom_' || lower(replace(ev, 'BOOKING_', '')), 'organization', org_id);
  return jsonb_build_object('stored', true, 'organizationId', org_id, 'createdLead', created_lead);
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
