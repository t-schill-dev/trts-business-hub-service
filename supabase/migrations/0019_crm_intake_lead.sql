-- Lead intake: a message from the website form or the price estimator.
-- Called only by the API's public intake route, never by a signed-in person.
-- A known email is added to that record as a timeline note; a new email makes a
-- lead with one deal in "To contact". Nothing here ever gives portal access.

create function portal.crm_intake_lead(p jsonb) returns jsonb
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
  org_id uuid;
  deal_id uuid;
begin
  if v_email = '' or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(v_name) = 0 then
    raise exception 'portal:invalid_input';
  end if;
  v_title := case v_source when 'price_estimator' then 'Price estimator request' else 'Website form message' end;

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

  insert into portal.organizations (name, lifecycle, source)
  values (left(coalesce(nullif(v_org, ''), v_name), 200), 'lead', v_source)
  returning id into org_id;
  insert into portal.crm_contacts (organization_id, name, email, is_main)
  values (org_id, left(v_name, 200), v_email, true);
  insert into portal.crm_deals (organization_id, title, need)
  values (org_id, left(coalesce(nullif(v_org, ''), v_name), 200), v_message)
  returning id into deal_id;
  insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage) values (deal_id, null, 'to_contact');
  insert into portal.crm_timeline (organization_id, kind, title, body)
  values (org_id, 'lead_created', 'Lead created: ' || lower(v_title), v_message);
  perform portal.log_activity(org_id, null, 'lead_created', 'organization', org_id);
  return jsonb_build_object('organizationId', org_id, 'created', true);
end;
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
