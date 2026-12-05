-- Today's few (0065). Applied on UAT on 5 Dec 2026.
-- Plan: docs/phases/import-contacts-and-motion-plan-2026-12-05.md part 3 (last), decision log A6.
-- Suggestions only, never automatic. crm_todays_few lists up to 5 contacts a day that are not on the pipeline,
-- skipping anyone marked do not contact, ranked by the Fit tag (Strong first), then oldest import, then oldest
-- record. The 5 is a daily total: what was added from the list today (US Eastern) is subtracted.
-- crm_add_todays_few adds one person to New with the owner's click, through crm_add_to_pipeline (so the
-- column limit and its one confirmation still apply), and logs it. No table changes.

create function portal.crm_todays_few(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with used as (
    select count(*)::integer as n from portal.activity_log a
     where a.event = 'todays_few_added'
       and (a.created_at at time zone 'America/New_York')::date = (portal.p_now(p) at time zone 'America/New_York')::date
  ), pool as (
    select o.id, o.name, o.source, o.tags, b.created_at as imported_at, o.created_at,
           case
             when exists (select 1 from unnest(o.tags) t where lower(t) in ('fit: strong', 'fit: high', 'fit: good')) then 1
             when exists (select 1 from unnest(o.tags) t where lower(t) in ('fit: medium', 'fit: ok', 'fit: fair')) then 2
             when exists (select 1 from unnest(o.tags) t where lower(t) like 'fit: %') then 3
             else 4 end as fit_rank,
           (select t from unnest(o.tags) t where lower(t) like 'fit: %' limit 1) as fit_tag,
           c.name as contact_name
      from portal.organizations o
      left join portal.import_batches b on b.id = o.import_batch_id
      left join lateral (select x.name from portal.crm_contacts x where x.organization_id = o.id order by x.is_main desc, x.created_at limit 1) c on true
     where o.lifecycle = 'lead' and o.archived_at is null and not o.do_not_contact
       and not exists (select 1 from portal.crm_deals d where d.organization_id = o.id and d.stage <> 'lost')
  ), picked as (
    select * from pool order by fit_rank, imported_at nulls last, created_at, name
     limit greatest(0, 5 - (select n from used))
  )
  select jsonb_build_object(
    'limit', 5, 'addedToday', (select n from used),
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'organizationId', k.id, 'name', k.name, 'contactName', k.contact_name, 'source', k.source,
        'fit', k.fit_tag, 'tags', to_jsonb(k.tags), 'importedAt', k.imported_at)
        order by k.fit_rank, k.imported_at nulls last, k.created_at, k.name) from picked k), '[]'::jsonb));
$$;

-- p: adminId, organizationId, force, now. Same answer as crm_add_to_pipeline.
create function portal.crm_add_todays_few(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  r jsonb;
begin
  perform portal.require_owner(admin_id);
  -- Only someone currently on the list can be added this way, so the daily total holds.
  if not exists (select 1 from jsonb_array_elements(portal.crm_todays_few(p) -> 'items') i where (i ->> 'organizationId')::uuid = org) then
    perform portal.err('not_found');
  end if;
  r := portal.crm_add_to_pipeline(jsonb_build_object('adminId', admin_id, 'organizationIds', jsonb_build_array(org),
         'stage', 'to_contact', 'force', coalesce((p ->> 'force')::boolean, false), 'now', p ->> 'now'));
  if (r ->> 'added')::integer > 0 then
    perform portal.log_activity(org, admin_id, 'todays_few_added', 'organization', org);
  end if;
  return r;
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
