-- Add contacts to the pipeline in a batch, the column limits, and quiet leads (0062). Applied on UAT on 5 Dec 2026.
-- Plan: docs/phases/import-contacts-and-motion-plan-2026-12-05.md (part 3) and docs/phases/decision-log-2026-12-05.md (A4, A5).
--  - crm_add_to_pipeline: owner ticks contacts, chooses a stage (default New); each contact with no open deal gets
--    one. New and Contacted hold 25 deals each: past that, nothing is written and the answer says what the count
--    would be, so the screen can ask once; force = true goes ahead (one confirmation overrides the limit).
--  - crm_quiet_leads: open leads in New, Contacted or Call booked with no activity for 21 days (a stage move, a
--    timeline entry, a booking). It only lists; moving them is the owner's click.
--  - crm_move_stages: one stage for many deals, by calling crm_move_stage for each (same history, timeline, log).
--  - crm_pipeline_settings: the four numbers in one place (25, 25, 8 cards per column, 21 quiet days).
--  - crm_create_lead gets addToPipeline (default true). With false the contact has no deal (Contacts only).
-- No table changes. Four new functions and one replaced.

create function portal.crm_pipeline_settings(p jsonb) returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('newLimit', 25, 'contactedLimit', 25, 'cardsPerColumn', 8, 'quietDays', 21);
$$;

-- p: adminId, organizationIds (1 to 500), stage (default to_contact), force, now.
create function portal.crm_add_to_pipeline(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  v_stage text := coalesce(nullif(p ->> 'stage', ''), 'to_contact');
  force boolean := coalesce((p ->> 'force')::boolean, false);
  ids uuid[];
  o record;
  eligible uuid[] := '{}';
  skipped jsonb := '[]'::jsonb;
  lim integer;
  cur integer;
  deal_id uuid;
begin
  perform portal.require_owner(admin_id);
  if v_stage not in ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'nurture') then
    perform portal.err('invalid_input');
  end if;
  ids := array(select distinct x::uuid from jsonb_array_elements_text(coalesce(p -> 'organizationIds', '[]'::jsonb)) x);
  if cardinality(ids) = 0 or cardinality(ids) > 500 then perform portal.err('invalid_input'); end if;

  for o in
    select i.id, g.id as found_id, g.lifecycle, g.archived_at,
           exists (select 1 from portal.crm_deals d where d.organization_id = i.id and d.stage <> 'lost') as has_deal
      from unnest(ids) as i(id)
      left join portal.organizations g on g.id = i.id
  loop
    if o.found_id is null or o.archived_at is not null then
      skipped := skipped || jsonb_build_object('organizationId', o.id, 'reason', 'not_found');
    elsif o.lifecycle <> 'lead' then
      skipped := skipped || jsonb_build_object('organizationId', o.id, 'reason', 'not_a_lead');
    elsif o.has_deal then
      skipped := skipped || jsonb_build_object('organizationId', o.id, 'reason', 'has_deal');
    else
      eligible := eligible || o.id;
    end if;
  end loop;

  lim := case v_stage when 'to_contact' then 25 when 'contacted' then 25 else null end;
  if lim is not null and cardinality(eligible) > 0 and not force then
    select count(*) into cur from portal.crm_deals d join portal.organizations g on g.id = d.organization_id
     where d.stage = v_stage and g.archived_at is null;
    if cur + cardinality(eligible) > lim then
      return jsonb_build_object('added', 0, 'stage', v_stage, 'skipped', skipped,
        'needsConfirm', jsonb_build_object('current', cur, 'adding', cardinality(eligible), 'limit', lim));
    end if;
  end if;

  for o in select g.id, g.name from portal.organizations g where g.id = any(eligible) order by g.name loop
    insert into portal.crm_deals (organization_id, title, stage) values (o.id, o.name, v_stage) returning id into deal_id;
    insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by) values (deal_id, null, v_stage, admin_id);
    insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
    values (o.id, 'stage_change', 'Added to the pipeline: ' || portal.crm_stage_label(v_stage), admin_id);
    perform portal.log_activity(o.id, admin_id, 'deal_added_to_pipeline', 'deal', deal_id, jsonb_build_object('stage', v_stage));
  end loop;
  return jsonb_build_object('added', cardinality(eligible), 'stage', v_stage, 'skipped', skipped, 'needsConfirm', null);
end;
$$;

-- Open leads with no activity for the quiet days (default 21), oldest first, at most 500.
create function portal.crm_quiet_leads(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with q as (
    select d.id as deal_id, o.id as organization_id, o.name, d.stage, c.name as contact_name,
           greatest(d.created_at,
                    coalesce((select max(h.created_at) from portal.crm_deal_stage_history h where h.deal_id = d.id), d.created_at),
                    coalesce((select max(t.created_at) from portal.crm_timeline t where t.organization_id = o.id), d.created_at),
                    coalesce((select max(b.created_at) from portal.crm_bookings b where b.organization_id = o.id), d.created_at)) as last_at
      from portal.crm_deals d
      join portal.organizations o on o.id = d.organization_id
      left join lateral (
        select x.name from portal.crm_contacts x where x.organization_id = o.id order by x.is_main desc, x.created_at limit 1
      ) c on true
     where d.stage in ('to_contact', 'contacted', 'meeting_scheduled')
       and o.lifecycle = 'lead' and o.archived_at is null
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'dealId', q.deal_id, 'organizationId', q.organization_id, 'organizationName', q.name, 'stage', q.stage,
      'contactName', q.contact_name, 'lastActivityAt', q.last_at,
      'daysQuiet', floor(extract(epoch from (portal.p_now(p) - q.last_at)) / 86400)::integer)
    order by q.last_at), '[]'::jsonb)
  from (select * from q
         where q.last_at <= portal.p_now(p) - make_interval(days => coalesce(nullif(p ->> 'days', '')::integer, 21))
         order by q.last_at limit 500) q;
$$;

-- One stage for many deals (at most 200). Lost and Won are not offered here: they need a reason or a client.
create function portal.crm_move_stages(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  v_stage text := p ->> 'stage';
  ids uuid[];
  i uuid;
  n integer := 0;
begin
  perform portal.require_owner(admin_id);
  if v_stage is null or v_stage not in ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'nurture') then
    perform portal.err('invalid_input');
  end if;
  ids := array(select distinct x::uuid from jsonb_array_elements_text(coalesce(p -> 'dealIds', '[]'::jsonb)) x);
  if cardinality(ids) = 0 or cardinality(ids) > 200 then perform portal.err('invalid_input'); end if;
  foreach i in array ids loop
    perform portal.crm_move_stage(jsonb_build_object('adminId', admin_id, 'dealId', i, 'stage', v_stage, 'now', p ->> 'now'));
    n := n + 1;
  end loop;
  return jsonb_build_object('moved', n, 'stage', v_stage);
end;
$$;

-- Add contact: the same function as before, with addToPipeline (default true, as before). false = the person and
-- organization are created and no deal, so nothing lands on the board.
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
  with_deal boolean := coalesce((p ->> 'addToPipeline')::boolean, true);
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
      'emails', case when nullif(trim(coalesce(p ->> 'email', '')), '') is null then '[]'::jsonb
                     else jsonb_build_array(lower(trim(p ->> 'email'))) end,
      'name', p ->> 'organizationName'));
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

  if with_deal then
    insert into portal.crm_deals (organization_id, title, need, next_step, follow_up_on)
    values (org_id, trim(p ->> 'organizationName'), nullif(trim(coalesce(p ->> 'need', '')), ''),
            nullif(trim(coalesce(p ->> 'nextStep', '')), ''), (p ->> 'followUpOn')::date)
    returning id into deal_id;
    insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by)
    values (deal_id, null, 'to_contact', admin_id);
  end if;
  insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
  values (org_id, 'lead_created', case when with_deal then 'Lead created' else 'Contact added' end, admin_id);
  perform portal.log_activity(org_id, admin_id, 'lead_created', 'organization', org_id);

  return jsonb_build_object('created', true, 'organizationId', org_id, 'dealId', deal_id);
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
