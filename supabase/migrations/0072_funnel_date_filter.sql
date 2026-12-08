-- Funnel: optional year and month filter. A deal counts in the month it was
-- created (when the lead entered the funnel), in Eastern time like the rest of
-- the hub. A tracked link's lead count uses the month the contact was created.
-- No year and no month (the old call) counts everything, so nothing changes
-- until the screen asks for a period. Same grants as before: service role only.

create or replace function portal.crm_funnel(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with f as (
    select nullif(p ->> 'year', '')::int as yr, nullif(p ->> 'month', '')::int as mo
  )
  select jsonb_build_object(
    'sources', coalesce((
      select jsonb_agg(row_to_json(s)::jsonb order by s.total desc, s.source)
      from (
        select coalesce(o.source, 'No source') as source,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'lead')::int as lead,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'opportunity')::int as opportunity,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'client')::int as client,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'closed')::int as closed,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'later')::int as later,
          count(*)::int as total,
          coalesce(sum(d.value_estimate) filter (where d.stage = 'won'), 0)::float8 as "clientValue"
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id, f
        where (f.yr is null or extract(year from d.created_at at time zone 'America/New_York') = f.yr)
          and (f.mo is null or extract(month from d.created_at at time zone 'America/New_York') = f.mo)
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
          count(*) filter (where portal.crm_stage_category(d.stage) = 'later')::int as later,
          count(*)::int as total,
          coalesce(sum(d.value_estimate) filter (where d.stage = 'won'), 0)::float8 as "clientValue"
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id, f
        where (f.yr is null or extract(year from d.created_at at time zone 'America/New_York') = f.yr)
          and (f.mo is null or extract(month from d.created_at at time zone 'America/New_York') = f.mo)
        group by coalesce(o.origin, 'unknown')
      ) s
    ), '[]'::jsonb),
    -- Every source, who reached out first and stage with its count and proposal value, so the screen
    -- can slice by source and stage without asking again.
    'cells', coalesce((
      select jsonb_agg(row_to_json(c)::jsonb)
      from (
        select coalesce(o.source, 'No source') as source, coalesce(o.origin, 'unknown') as origin, d.stage,
          count(*)::int as count, coalesce(sum(d.value_estimate), 0)::float8 as value
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id, f
        where (f.yr is null or extract(year from d.created_at at time zone 'America/New_York') = f.yr)
          and (f.mo is null or extract(month from d.created_at at time zone 'America/New_York') = f.mo)
        group by 1, 2, 3
      ) c
    ), '[]'::jsonb),
    -- New contacts per month of the chosen year (the month filter is ignored here, it is the chart's x axis).
    'monthly', coalesce((
      select jsonb_agg(row_to_json(m)::jsonb)
      from (
        select extract(month from d.created_at at time zone 'America/New_York')::int as month,
          coalesce(o.source, 'No source') as source, d.stage, count(*)::int as count
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id, f
        where (f.yr is null or extract(year from d.created_at at time zone 'America/New_York') = f.yr)
        group by 1, 2, 3
      ) m
    ), '[]'::jsonb),
    'links', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'slug', l.slug, 'label', l.label, 'createdAt', l.created_at,
        'leads', (
          select count(*) from portal.organizations o, f
          where o.source = l.label
            and (f.yr is null or extract(year from o.created_at at time zone 'America/New_York') = f.yr)
            and (f.mo is null or extract(month from o.created_at at time zone 'America/New_York') = f.mo)
        )::int)
        order by l.created_at desc)
      from portal.crm_links l
    ), '[]'::jsonb)
  );
$$;

revoke all on function portal.crm_funnel(jsonb) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function portal.crm_funnel(jsonb) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function portal.crm_funnel(jsonb) to service_role;
  end if;
end
$$;
