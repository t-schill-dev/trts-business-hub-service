-- CRM and portal as one record for each client.
-- 1. Archiving a client makes it a Past client; restoring makes it a Client again.
--    Existing archived clients are moved to Past client once.
-- 2. The contacts list keeps past clients (shown under the Past clients tab).
-- 3. The contact record shows the portal side: project progress, who has access,
--    last sign-ins, and portal activity (invites, first sign-ins, steps done).
-- 4. Today lists client onboarding steps that are waiting on the owner.
-- No new tables. Same rules as before: only the API (service role) calls these.

-- ------------------------------------------------------ archive = past client
create or replace function portal.admin_set_client_archived(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  archive boolean := (p ->> 'archived')::boolean;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  update portal.organizations
     set archived_at = case when archive then now() else null end,
         lifecycle = case
           when lifecycle = 'lead' then lifecycle
           when archive then 'past_client'
           else 'client' end
   where id = org_id;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(org_id, (p ->> 'adminId')::uuid,
    case when archive then 'client_archived' else 'client_restored' end, 'organization', org_id);
  return jsonb_build_object('ok', true);
end;
$$;

update portal.organizations
   set lifecycle = 'past_client'
 where archived_at is not null and lifecycle = 'client';

-- --------------------------------------------- contacts list keeps past clients
create or replace function portal.crm_list_contacts(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'organizationId', o.id, 'name', o.name, 'lifecycle', o.lifecycle, 'tags', to_jsonb(o.tags),
    'source', o.source, 'contactName', coalesce(c.name, pp.name),
    'stage', d.stage, 'followUpOn', d.follow_up_on,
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
    -- clients added straight through the Add client wizard have no CRM contact yet
    select coalesce(nullif(x.display_name, ''), x.email) as name from portal.people x
     where x.organization_id = o.id and x.active
     order by x.created_at limit 1
  ) pp on true
  left join lateral (
    select y.stage, y.follow_up_on from portal.crm_deals y where y.organization_id = o.id
    order by (y.stage = 'lost'), y.created_at desc limit 1
  ) d on true;
$$;

-- -------------------------------------------- the portal side of a contact record
-- Portal events worth showing on the sales timeline. CRM events (notes, stage
-- changes, lead invited) are already on crm_timeline and are left out here.
create function portal.crm_portal_event(e text) returns boolean
language sql
immutable
set search_path = ''
as $$
  select e in ('client_created', 'invitation_sent', 'invitation_resent', 'person_added',
               'person_removed', 'person_reactivated', 'step_done', 'step_reopened',
               'phase_changed', 'approver_changed', 'comment_added', 'client_archived',
               'client_restored');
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
      'id', org.id, 'name', org.name, 'lifecycle', org.lifecycle, 'source', org.source,
      'tags', to_jsonb(org.tags), 'createdAt', org.created_at, 'archivedAt', org.archived_at),
    'contacts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', c.id, 'name', c.name, 'email', c.email, 'title', c.title, 'phone', c.phone, 'isMain', c.is_main)
        order by c.is_main desc, c.created_at)
      from portal.crm_contacts c where c.organization_id = org.id), '[]'::jsonb),
    'deals', coalesce((select jsonb_agg(jsonb_build_object(
        'id', d.id, 'title', d.title, 'need', d.need, 'stage', d.stage, 'nextStep', d.next_step,
        'followUpOn', d.follow_up_on, 'valueEstimate', d.value_estimate, 'wonAt', d.won_at)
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

-- ------------------------------------------- Today: steps waiting on the owner
create or replace function portal.crm_today(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'tasks', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.id, 'title', t.title, 'dueOn', t.due_on, 'done', t.done_at is not null,
        'organizationId', o.id, 'organizationName', o.name)
        order by (t.done_at is not null), t.due_on nulls last, t.created_at)
      from portal.crm_tasks t
      left join portal.organizations o on o.id = t.organization_id
      where t.done_at is null or t.done_at > portal.p_now(p) - interval '1 day'
    ), '[]'::jsonb),
    'followUps', coalesce((
      select jsonb_agg(jsonb_build_object(
        'dealId', d.id, 'organizationId', o.id, 'organizationName', o.name,
        'stage', d.stage, 'followUpOn', d.follow_up_on, 'nextStep', d.next_step)
        order by d.follow_up_on, d.created_at)
      from portal.crm_deals d
      join portal.organizations o on o.id = d.organization_id
      where d.follow_up_on is not null and d.stage not in ('won', 'lost')
    ), '[]'::jsonb),
    'calls', coalesce((
      select jsonb_agg(jsonb_build_object(
        'uid', k.uid, 'title', k.title, 'startsAt', k.starts_at,
        'organizationId', o.id, 'organizationName', o.name)
        order by k.starts_at)
      from portal.crm_bookings k
      join portal.organizations o on o.id = k.organization_id
      where k.status = 'booked'
        and k.starts_at between portal.p_now(p) - interval '12 hours' and portal.p_now(p) + interval '7 days'
    ), '[]'::jsonb),
    'clientSteps', coalesce((
      select jsonb_agg(jsonb_build_object(
        'stepId', s.id, 'title', s.title, 'dueAt', s.due_at,
        'organizationId', o.id, 'organizationName', o.name)
        order by s.due_at nulls last, o.name, s.sort_order)
      from portal.steps s
      join portal.projects pr on pr.id = s.project_id and pr.phase <> 'closed'
      join portal.organizations o on o.id = pr.organization_id
      where o.lifecycle = 'client' and o.archived_at is null
        and s.status = 'open' and portal.step_state(s) = 'waiting_on_owner'
    ), '[]'::jsonb)
  );
$$;

revoke all on function portal.crm_portal_event(text) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function portal.crm_portal_event(text) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function portal.crm_portal_event(text) to service_role;
  end if;
end
$$;
