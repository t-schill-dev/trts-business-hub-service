-- Nurture is "Later", not Closed.
--
-- The app shows Nurture under Later on the board, the Contacts tab and the
-- record, but crm_stage_category put it with Lost under 'closed', so the
-- Funnel counted a deal waiting for a later follow-up as lost. Nurture now
-- has its own category, the funnel reports it as `later`, and `closed`
-- means Lost only. crm_funnel is the only caller of crm_stage_category.

create or replace function portal.crm_stage_category(stage text) returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when stage in ('to_contact', 'contacted', 'meeting_scheduled') then 'lead'
    when stage in ('in_conversation', 'proposal_sent') then 'opportunity'
    when stage = 'won' then 'client'
    when stage = 'nurture' then 'later'
    else 'closed' end;
$$;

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
          count(*) filter (where portal.crm_stage_category(d.stage) = 'later')::int as later,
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
          count(*) filter (where portal.crm_stage_category(d.stage) = 'later')::int as later,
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
