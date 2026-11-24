-- CRM: Invite to portal. A lead becomes a client in one transaction: the
-- organization's lifecycle changes, its people, project and onboarding steps
-- are created (same as the Add client wizard), the open deal is marked Won and
-- the timeline records it. Portal access still only starts when the welcome
-- email goes out (admin_mark_invited), so a saved draft gives nobody access.

alter table portal.crm_timeline drop constraint crm_timeline_kind_check;
alter table portal.crm_timeline add constraint crm_timeline_kind_check
  check (kind in ('note', 'call', 'email', 'lead_created', 'stage_change', 'invited'));

create function portal.crm_invite_lead(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org_id uuid := (p ->> 'organizationId')::uuid;
  org portal.organizations;
  project_id uuid;
  contact jsonb;
  person_id uuid;
  approver_id uuid;
  approver_index integer := (p ->> 'approverIndex')::integer;
  idx integer := 0;
  people_out jsonb := '[]'::jsonb;
  v_email text;
  contacts jsonb := p -> 'contacts';
  deal portal.crm_deals;
begin
  perform portal.require_owner(admin_id);
  select * into org from portal.organizations where id = org_id for update;
  if not found then perform portal.err('not_found'); end if;
  if org.lifecycle <> 'lead' then perform portal.err('not_a_lead'); end if;
  if jsonb_typeof(contacts) is distinct from 'array' or jsonb_array_length(contacts) = 0 then
    perform portal.err('contacts_required');
  end if;
  if approver_index is null or approver_index < 0 or approver_index >= jsonb_array_length(contacts) then
    perform portal.err('approver_required');
  end if;

  update portal.organizations
     set lifecycle = 'client', status = 'draft',
         people_limit = coalesce((p -> 'organization' ->> 'peopleLimit')::integer, people_limit)
   where id = org_id;

  for contact in select value from jsonb_array_elements(contacts) loop
    v_email := lower(trim(contact ->> 'email'));
    if exists (select 1 from portal.admins a where a.email = v_email)
       or exists (select 1 from portal.people x where x.email = v_email) then
      perform portal.err('email_in_use');
    end if;
    insert into portal.people (organization_id, email, display_name)
    values (org_id, v_email, trim(coalesce(contact ->> 'displayName', '')))
    returning id into person_id;
    if idx = approver_index then approver_id := person_id; end if;
    people_out := people_out || jsonb_build_object('id', person_id, 'email', v_email);
    idx := idx + 1;
  end loop;

  insert into portal.projects (organization_id, name, approver_person_id)
  values (org_id, trim(p -> 'project' ->> 'name'), approver_id)
  returning id into project_id;
  perform portal.insert_steps(project_id, coalesce(p -> 'steps', '[]'::jsonb));

  -- The open deal is won (a deal already won or lost stays as it is).
  for deal in
    select * from portal.crm_deals
     where organization_id = org_id and stage not in ('won', 'lost')
     order by created_at limit 1
  loop
    update portal.crm_deals set stage = 'won', won_at = portal.p_now(p) where id = deal.id;
    insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by)
    values (deal.id, deal.stage, 'won', admin_id);
  end loop;

  insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
  values (org_id, 'invited', 'Set up as a client and invited to the portal', admin_id);
  perform portal.log_activity(org_id, admin_id, 'lead_invited', 'organization', org_id,
    jsonb_build_object('people', jsonb_array_length(contacts)));

  return jsonb_build_object('organizationId', org_id, 'projectId', project_id, 'people', people_out);
end;
$$;

-- ======================================================================= grants
-- Same lock as every earlier migration: only the API's service role may call these.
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
end
$$;
