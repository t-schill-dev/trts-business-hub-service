-- Proposal value and link on the deal, and revenue totals.
-- The value uses the existing crm_deals.value_estimate column (it was never filled in).
-- It stays on the deal, so a Won deal keeps it as the client's contract value.
-- Additive only: one new column, new functions, and the board and record gain fields.
-- The board also keeps Lost deals for 30 days (Closed column).

alter table portal.crm_deals add column proposal_url text
  check (proposal_url is null or (proposal_url like 'https://%' and length(proposal_url) <= 500));

-- Set or clear the proposal value and link. Owner only. Not for Lost deals.
create function portal.crm_set_proposal(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.crm_deals;
  v numeric(12, 2) := nullif(p ->> 'value', '')::numeric;
  u text := nullif(trim(coalesce(p ->> 'url', '')), '');
begin
  perform portal.require_owner(admin_id);
  select * into d from portal.crm_deals where id = (p ->> 'dealId')::uuid for update;
  if not found then
    raise exception 'portal:not_found';
  end if;
  if d.stage = 'lost' or (v is not null and v < 0) then
    raise exception 'portal:invalid_input';
  end if;
  if v is not distinct from d.value_estimate and u is not distinct from d.proposal_url then
    return jsonb_build_object('value', d.value_estimate, 'url', d.proposal_url);
  end if;
  update portal.crm_deals set value_estimate = v, proposal_url = u where id = d.id;
  insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
  values (d.organization_id, 'note',
          case when v is null then 'Proposal value cleared'
               else 'Proposal value: $' || to_char(v, 'FM999,999,990.00') end, admin_id);
  perform portal.log_activity(d.organization_id, admin_id, 'deal_proposal_value', 'deal', d.id,
    jsonb_build_object('value', v));
  return jsonb_build_object('value', v, 'url', u);
end;
$$;

-- Revenue by month: Won deals (by won date) and Lost deals (by lost date), plus what is
-- still open in the pipeline. Deals with no value count as 0 and are reported separately.
create function portal.crm_revenue(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'months', coalesce((
      select jsonb_agg(jsonb_build_object(
        'month', m.month, 'wonCount', m.won_count, 'wonValue', m.won_value,
        'lostCount', m.lost_count, 'lostValue', m.lost_value) order by m.month desc)
      from (
        select to_char(at, 'YYYY-MM') as month,
               count(*) filter (where kind = 'won') as won_count,
               coalesce(sum(value) filter (where kind = 'won'), 0) as won_value,
               count(*) filter (where kind = 'lost') as lost_count,
               coalesce(sum(value) filter (where kind = 'lost'), 0) as lost_value
          from (
            select won_at as at, 'won' as kind, value_estimate as value from portal.crm_deals where stage = 'won' and won_at is not null
            union all
            select lost_at, 'lost', value_estimate from portal.crm_deals where stage = 'lost' and lost_at is not null
          ) x group by 1
      ) m), '[]'::jsonb),
    'openValue', coalesce((select sum(value_estimate) from portal.crm_deals
                            where stage in ('in_conversation', 'proposal_sent')), 0),
    'openWithoutValue', (select count(*) from portal.crm_deals
                          where stage in ('in_conversation', 'proposal_sent') and value_estimate is null),
    'wonWithoutValue', (select count(*) from portal.crm_deals where stage = 'won' and value_estimate is null)
  );
$$;

create or replace function portal.crm_board(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'dealId', d.id, 'organizationId', o.id, 'organizationName', o.name,
    'stage', d.stage, 'contactName', c.name, 'source', o.source,
    'followUpOn', d.follow_up_on, 'nextStep', d.next_step, 'lifecycle', o.lifecycle,
    'contactEmail', c.email, 'proposalSentAt', d.proposal_sent_at,
    'valueEstimate', d.value_estimate, 'lostReason', d.lost_reason)
    order by d.created_at), '[]'::jsonb)
  from portal.crm_deals d
  join portal.organizations o on o.id = d.organization_id
  left join lateral (
    select x.name, x.email from portal.crm_contacts x where x.organization_id = o.id
    order by x.is_main desc, x.created_at limit 1
  ) c on true
  where o.archived_at is null
    -- Lost deals stay on the board for 30 days, then drop off (they are only temporary there)
    and (d.stage <> 'lost' or d.lost_at >= portal.p_now(p) - interval '30 days');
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
      'tags', to_jsonb(org.tags), 'createdAt', org.created_at, 'archivedAt', org.archived_at),
    'contacts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', c.id, 'name', c.name, 'email', c.email, 'title', c.title, 'phone', c.phone, 'isMain', c.is_main)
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

-- The Funnel also shows the value of the clients each source and each way of first contact brought in.
create or replace function portal.crm_funnel(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'sources', coalesce((
      select jsonb_agg(row_to_json(s)::jsonb order by s.total desc, s.source)
      from (
        select coalesce(o.source, 'No source') as source,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'lead')::int as lead,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'opportunity')::int as opportunity,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'client')::int as client,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'closed')::int as closed,
          count(*)::int as total,
          coalesce(sum(d.value_estimate) filter (where d.stage = 'won'), 0)::float8 as "clientValue"
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id
        group by coalesce(o.source, 'No source')
      ) s
    ), '[]'::jsonb),
    'origins', coalesce((
      select jsonb_agg(row_to_json(s)::jsonb order by s.origin)
      from (
        select coalesce(o.origin, 'unknown') as origin,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'lead')::int as lead,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'opportunity')::int as opportunity,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'client')::int as client,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'closed')::int as closed,
          count(*)::int as total,
          coalesce(sum(d.value_estimate) filter (where d.stage = 'won'), 0)::float8 as "clientValue"
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id
        group by coalesce(o.origin, 'unknown')
      ) s
    ), '[]'::jsonb),
    'links', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'slug', l.slug, 'label', l.label, 'createdAt', l.created_at,
        'leads', (select count(*) from portal.organizations o where o.source = l.label)::int)
        order by l.created_at desc)
      from portal.crm_links l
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
