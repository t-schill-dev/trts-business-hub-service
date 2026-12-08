-- Contacts list: add when the contact entered the funnel (its deal's created date, else the record's), so the
-- Contacts page can filter by year and month the same way the Funnel page does when you click through.
-- Only adds one field; same grants as before.

create or replace function portal.crm_list_contacts(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'organizationId', o.id, 'name', o.name, 'lifecycle', o.lifecycle, 'tags', to_jsonb(o.tags),
    'source', o.source, 'origin', o.origin, 'contactName', c.name,
    'stage', d.stage, 'followUpOn', d.follow_up_on,
    'createdAt', coalesce(d.created_at, o.created_at),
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
    select x.name from portal.crm_contacts x where x.organization_id = o.id and x.is_main
    limit 1
  ) c on true
  left join lateral (
    select y.stage, y.follow_up_on, y.created_at from portal.crm_deals y where y.organization_id = o.id
    order by (y.stage = 'lost'), y.created_at desc limit 1
  ) d on true;
$$;

revoke all on function portal.crm_list_contacts(jsonb) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function portal.crm_list_contacts(jsonb) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function portal.crm_list_contacts(jsonb) to service_role;
  end if;
end
$$;
