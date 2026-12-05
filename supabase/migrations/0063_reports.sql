-- Reports (0063). Applied on UAT on 5 Dec 2026.
-- Plan: docs/phases/marketing-accounts-and-reports-plan-2026-12-05.md (part 2), decision log R1 to R5.
-- One read-only function, admin_report(p), for the ten CSV reports. The owner only (checked here, not in the
-- route). It writes one activity_log row per download (who, which report, how many rows) and nothing else.
-- It reads no private notes, no timeline text and no Claude summaries. At most 10,000 rows (too_many_rows).
-- Dates are US Eastern. Reports: clients, pipeline, closed_deals, projects, invoices, contacts,
-- revenue_by_month, source_performance, quiet_leads, overdue_late.
-- p: adminId, name, from (date), to (date), days (quiet leads, default 21), now.
-- Answer: { columns: text[], rows: [[...]] } (every cell text or number or null).

create function portal.admin_report(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  v_name text := p ->> 'name';
  v_from date := nullif(p ->> 'from', '')::date;
  v_to date := nullif(p ->> 'to', '')::date;
  v_days integer := coalesce(nullif(p ->> 'days', '')::integer, 21);
  v_now timestamptz := portal.p_now(p);
  today date := (portal.p_now(p) at time zone 'America/New_York')::date;
  cols text[];
  rws jsonb;
begin
  perform portal.require_owner(admin_id);
  if v_name is null or v_days < 1 or v_days > 3650 or (v_from is not null and v_to is not null and v_from > v_to) then
    perform portal.err('invalid_input');
  end if;

  if v_name = 'clients' then
    cols := array['Client', 'Status', 'Phase', 'Waiting on', 'Open steps', 'Overdue steps', 'People', 'Last sign-in', 'Created', 'Closed'];
    select coalesce(jsonb_agg(jsonb_build_array(
        o.name, o.status, pr.phase,
        case when s.owner_open > 0 then 'You' when s.client_open > 0 then 'Client' else '' end,
        coalesce(s.open_steps, 0), coalesce(s.overdue_steps, 0),
        (select count(*) from portal.people x where x.organization_id = o.id and x.active),
        (select (max(l.created_at) at time zone 'America/New_York')::date from portal.sign_in_log l where l.organization_id = o.id and l.person_id is not null),
        (o.created_at at time zone 'America/New_York')::date,
        (pr.closed_at at time zone 'America/New_York')::date) order by o.name), '[]'::jsonb)
      into rws
      from portal.organizations o
      left join lateral (select x.phase, x.closed_at from portal.projects x where x.organization_id = o.id order by x.created_at desc limit 1) pr on true
      left join lateral (
        select count(*) filter (where st.status = 'open') as open_steps,
               count(*) filter (where st.status = 'open' and st.due_at < v_now) as overdue_steps,
               count(*) filter (where st.status = 'open' and st.for_whom = 'owner') as owner_open,
               count(*) filter (where st.status = 'open' and st.for_whom <> 'owner') as client_open
          from portal.steps st join portal.projects pj on pj.id = st.project_id where pj.organization_id = o.id) s on true
     where o.lifecycle = 'client' and o.archived_at is null;

  elsif v_name = 'pipeline' then
    cols := array['Organization', 'Main contact', 'Stage', 'Days in stage', 'Value', 'Next step', 'Follow-up', 'Source', 'Tags', 'Do not contact', 'Created'];
    select coalesce(jsonb_agg(jsonb_build_array(
        o.name, c.name, portal.crm_stage_label(d.stage),
        floor(extract(epoch from (v_now - coalesce(h.at, d.created_at))) / 86400)::integer,
        d.value_estimate, d.next_step, d.follow_up_on, o.source, array_to_string(o.tags, '; '),
        case when o.do_not_contact then 'yes' else '' end,
        (d.created_at at time zone 'America/New_York')::date) order by o.name), '[]'::jsonb)
      into rws
      from portal.crm_deals d
      join portal.organizations o on o.id = d.organization_id
      left join lateral (select x.name from portal.crm_contacts x where x.organization_id = o.id order by x.is_main desc, x.created_at limit 1) c on true
      left join lateral (select max(x.created_at) as at from portal.crm_deal_stage_history x where x.deal_id = d.id) h on true
     where d.stage not in ('won', 'lost') and o.archived_at is null
       and (v_from is null or (d.created_at at time zone 'America/New_York')::date >= v_from)
       and (v_to is null or (d.created_at at time zone 'America/New_York')::date <= v_to);

  elsif v_name = 'closed_deals' then
    cols := array['Organization', 'Outcome', 'Value', 'Closed', 'Lost reason', 'Days from first contact to close'];
    select coalesce(jsonb_agg(jsonb_build_array(
        o.name, case d.stage when 'won' then 'Won' else 'Lost' end, d.value_estimate,
        (coalesce(d.won_at, d.lost_at) at time zone 'America/New_York')::date, d.lost_reason,
        floor(extract(epoch from (coalesce(d.won_at, d.lost_at) - d.created_at)) / 86400)::integer)
        order by coalesce(d.won_at, d.lost_at) desc), '[]'::jsonb)
      into rws
      from portal.crm_deals d join portal.organizations o on o.id = d.organization_id
     where d.stage in ('won', 'lost') and coalesce(d.won_at, d.lost_at) is not null
       and (v_from is null or (coalesce(d.won_at, d.lost_at) at time zone 'America/New_York')::date >= v_from)
       and (v_to is null or (coalesce(d.won_at, d.lost_at) at time zone 'America/New_York')::date <= v_to);

  elsif v_name = 'projects' then
    cols := array['Client', 'Project', 'Phase', 'Started', 'Steps done', 'Steps open', 'Deliverables in review', 'Requirements waiting', 'Change requests', 'Invoices outstanding'];
    select coalesce(jsonb_agg(jsonb_build_array(
        o.name, pj.name, pj.phase, (pj.created_at at time zone 'America/New_York')::date,
        (select count(*) from portal.steps s where s.project_id = pj.id and s.status = 'done'),
        (select count(*) from portal.steps s where s.project_id = pj.id and s.status = 'open'),
        (select count(*) from portal.deliverables x where x.project_id = pj.id and x.status = 'in_review'),
        (select count(*) from portal.requirements x where x.project_id = pj.id and x.status in ('new', 'small')),
        (select count(*) from portal.requirements x where x.project_id = pj.id and x.status = 'change_request'),
        (select count(*) from portal.invoices x where x.project_id = pj.id and x.status = 'sent')) order by o.name, pj.created_at), '[]'::jsonb)
      into rws
      from portal.projects pj join portal.organizations o on o.id = pj.organization_id
     where (v_from is null or (pj.created_at at time zone 'America/New_York')::date >= v_from)
       and (v_to is null or (pj.created_at at time zone 'America/New_York')::date <= v_to);

  elsif v_name = 'invoices' then
    cols := array['Client', 'Project', 'Label', 'Amount', 'Currency', 'Status', 'Sent', 'Paid', 'Days past follow-up'];
    select coalesce(jsonb_agg(jsonb_build_array(
        o.name, pj.name, i.label, round(i.amount_cents / 100.0, 2), i.currency, i.status, i.sent_on, i.paid_on,
        case when i.status = 'sent' and i.follow_up_on < today then today - i.follow_up_on end)
        order by coalesce(i.sent_on, (i.created_at at time zone 'America/New_York')::date) desc), '[]'::jsonb)
      into rws
      from portal.invoices i
      join portal.organizations o on o.id = i.organization_id
      left join portal.projects pj on pj.id = i.project_id
     where (v_from is null or coalesce(i.sent_on, (i.created_at at time zone 'America/New_York')::date) >= v_from)
       and (v_to is null or coalesce(i.sent_on, (i.created_at at time zone 'America/New_York')::date) <= v_to);

  elsif v_name = 'contacts' then
    cols := array['Name', 'Organization', 'Role', 'Email', 'Phone', 'Category', 'Stage', 'Source', 'Tags', 'Do not contact', 'Last activity'];
    select coalesce(jsonb_agg(jsonb_build_array(
        x.name, o.name, x.title, x.email, x.phone,
        case o.lifecycle when 'lead' then 'Lead' when 'client' then 'Client' else 'Past client' end,
        case when d.stage is null then '' else portal.crm_stage_label(d.stage) end,
        o.source, array_to_string(o.tags, '; '), case when o.do_not_contact then 'yes' else '' end,
        (greatest(o.updated_at, (select max(t.created_at) from portal.crm_timeline t where t.organization_id = o.id))
           at time zone 'America/New_York')::date) order by o.name, x.name), '[]'::jsonb)
      into rws
      from portal.crm_contacts x
      join portal.organizations o on o.id = x.organization_id
      left join lateral (select y.stage from portal.crm_deals y where y.organization_id = o.id order by (y.stage = 'lost'), y.created_at desc limit 1) d on true
     where o.archived_at is null;

  elsif v_name = 'revenue_by_month' then
    cols := array['Month', 'New deals', 'Won deals', 'Won value', 'Lost deals', 'Lost value'];
    select coalesce(jsonb_agg(jsonb_build_array(
        to_char(m.month, 'YYYY-MM'),
        (select count(*) from portal.crm_deals d where date_trunc('month', d.created_at at time zone 'America/New_York') = m.month),
        (select count(*) from portal.crm_deals d where d.won_at is not null and date_trunc('month', d.won_at at time zone 'America/New_York') = m.month),
        (select coalesce(sum(d.value_estimate), 0) from portal.crm_deals d where d.won_at is not null and date_trunc('month', d.won_at at time zone 'America/New_York') = m.month),
        (select count(*) from portal.crm_deals d where d.lost_at is not null and date_trunc('month', d.lost_at at time zone 'America/New_York') = m.month),
        (select coalesce(sum(d.value_estimate), 0) from portal.crm_deals d where d.lost_at is not null and date_trunc('month', d.lost_at at time zone 'America/New_York') = m.month))
        order by m.month), '[]'::jsonb)
      into rws
      from (select generate_series(
              date_trunc('month', coalesce(v_from, today - 365)::timestamp),
              date_trunc('month', coalesce(v_to, today)::timestamp), interval '1 month') as month) m;

  elsif v_name = 'source_performance' then
    cols := array['Source', 'Organizations', 'Deals', 'Reached Contacted', 'Reached Call booked', 'Reached Qualified', 'Reached Proposal sent', 'Won', 'Lost'];
    select coalesce(jsonb_agg(jsonb_build_array(g.src, g.orgs, g.deals, g.r1, g.r2, g.r3, g.r4, g.won, g.lost) order by g.src), '[]'::jsonb)
      into rws
      from (
        select s.src, count(distinct s.org_id) as orgs, count(s.deal_id) as deals,
               count(*) filter (where s.reached_contacted) as r1, count(*) filter (where s.reached_call) as r2,
               count(*) filter (where s.reached_qualified) as r3, count(*) filter (where s.reached_proposal) as r4,
               count(*) filter (where s.stage = 'won') as won, count(*) filter (where s.stage = 'lost') as lost
          from (
            select coalesce(nullif(o.source, ''), 'Not set') as src, o.id as org_id, d.id as deal_id, d.stage,
                   exists (select 1 from portal.crm_deal_stage_history h where h.deal_id = d.id and h.to_stage in ('contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent', 'won')) as reached_contacted,
                   exists (select 1 from portal.crm_deal_stage_history h where h.deal_id = d.id and h.to_stage in ('meeting_scheduled', 'in_conversation', 'proposal_sent', 'won')) as reached_call,
                   exists (select 1 from portal.crm_deal_stage_history h where h.deal_id = d.id and h.to_stage in ('in_conversation', 'proposal_sent', 'won')) as reached_qualified,
                   exists (select 1 from portal.crm_deal_stage_history h where h.deal_id = d.id and h.to_stage in ('proposal_sent', 'won')) as reached_proposal
              from portal.organizations o
              left join portal.crm_deals d on d.organization_id = o.id
             where o.archived_at is null
               and (v_from is null or d.id is null or (d.created_at at time zone 'America/New_York')::date >= v_from)
               and (v_to is null or d.id is null or (d.created_at at time zone 'America/New_York')::date <= v_to)
          ) s group by s.src
      ) g;

  elsif v_name = 'quiet_leads' then
    cols := array['Organization', 'Main contact', 'Stage', 'Days quiet', 'Last activity', 'Source', 'Do not contact'];
    select coalesce(jsonb_agg(jsonb_build_array(
        q ->> 'organizationName', q ->> 'contactName', portal.crm_stage_label(q ->> 'stage'),
        (q ->> 'daysQuiet')::integer, ((q ->> 'lastActivityAt')::timestamptz at time zone 'America/New_York')::date,
        o.source, case when o.do_not_contact then 'yes' else '' end) order by (q ->> 'lastActivityAt')), '[]'::jsonb)
      into rws
      from jsonb_array_elements(portal.crm_quiet_leads(jsonb_build_object('days', v_days, 'now', p ->> 'now'))) q
      join portal.organizations o on o.id = (q ->> 'organizationId')::uuid;

  elsif v_name = 'overdue_late' then
    cols := array['Kind', 'Client', 'What', 'Was due', 'Days late', 'With'];
    select coalesce(jsonb_agg(jsonb_build_array(r.kind, r.client, r.what, r.due, today - r.due, r.with_whom) order by r.due), '[]'::jsonb)
      into rws
      from (
        select 'Step' as kind, o.name as client, st.title as what, (st.due_at at time zone 'America/New_York')::date as due,
               case when st.for_whom = 'owner' then 'You' else 'Client' end as with_whom
          from portal.steps st join portal.projects pj on pj.id = st.project_id join portal.organizations o on o.id = pj.organization_id
         where st.status = 'open' and st.due_at is not null and st.due_at < v_now
        union all
        select 'Invoice', o.name, i.label, i.follow_up_on, 'Client'
          from portal.invoices i join portal.organizations o on o.id = i.organization_id
         where i.status = 'sent' and i.follow_up_on is not null and i.follow_up_on < today
      ) r;

  else
    perform portal.err('invalid_input');
  end if;

  if jsonb_array_length(rws) > 10000 then
    perform portal.err('too_many_rows');
  end if;
  perform portal.log_activity(null, admin_id, 'report_exported', 'report', null,
    jsonb_build_object('report', v_name, 'rows', jsonb_array_length(rws)));
  return jsonb_build_object('columns', to_jsonb(cols), 'rows', rws);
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
