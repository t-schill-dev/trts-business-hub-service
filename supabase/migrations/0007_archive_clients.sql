-- Archive a client: it leaves the main client list but keeps everything.
-- Archiving does not change sign-in; use Remove access for that.

alter table portal.organizations add column archived_at timestamptz;

-- Same list as 0005, plus archivedAt. Archived clients still sort by the same rules.
create or replace function portal.admin_list_clients(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with b as (
    select portal.month_start(portal.p_now(p), 0) as this_month, portal.p_now(p) as now_at
  ),
  rows as (
    select
      o.id, o.name, o.status, o.people_limit, o.created_at, o.archived_at,
      pr.id as project_id, pr.name as project_name, pr.phase,
      (select count(*) from portal.people x where x.organization_id = o.id and x.active) as people_active,
      (select count(*) from portal.people x
         where x.organization_id = o.id and x.active and x.invited_at is null) as not_invited,
      (select max(l.created_at) from portal.sign_in_log l
         where l.organization_id = o.id and l.person_id is not null and l.event = 'signed_in') as last_sign_in,
      (select count(*) from portal.sign_in_log l, b
         where l.organization_id = o.id and l.event in ('code_requested', 'code_refused_cap')
           and l.created_at >= b.this_month) as codes_this_month,
      (select count(*) from portal.sign_in_log l, b
         where l.organization_id = o.id and l.event = 'signed_in'
           and l.created_at >= b.this_month) as sign_ins_this_month,
      (select count(*) from portal.steps s where s.project_id = pr.id and s.status = 'open') as open_steps,
      (select count(*) from portal.steps s, b
         where s.project_id = pr.id and s.status = 'open' and s.due_at < b.now_at) as overdue_steps,
      (select case when portal.step_state(s) = 'waiting_on_owner' then 'owner' else 'client' end
         from portal.steps s
        where s.project_id = pr.id and s.status = 'open' and not portal.step_locked(s)
        order by (portal.step_state(s) = 'waiting_on_owner'), s.sort_order
        limit 1) as waiting_on,
      greatest(
        o.updated_at,
        (select max(a.created_at) from portal.activity_log a where a.organization_id = o.id),
        (select max(l.created_at) from portal.sign_in_log l where l.organization_id = o.id)
      ) as last_activity
    from portal.organizations o
    left join lateral (
      select * from portal.projects x
       where x.organization_id = o.id and x.phase <> 'closed'
       order by x.created_at limit 1
    ) pr on true
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', id, 'name', name, 'status', status, 'peopleLimit', people_limit,
      'peopleActive', people_active, 'notInvited', not_invited,
      'projectId', project_id, 'projectName', project_name, 'phase', phase,
      'lastClientSignIn', last_sign_in, 'codesThisMonth', codes_this_month,
      'signInsThisMonth', sign_ins_this_month, 'openSteps', open_steps,
      'overdueSteps', overdue_steps, 'waitingOn', waiting_on,
      'lastActivityAt', last_activity, 'createdAt', created_at,
      'archivedAt', archived_at)
    order by (status = 'closed'), (overdue_steps = 0), last_activity asc nulls first, name), '[]'::jsonb)
  from rows;
$$;

-- Archive or restore a client. Refuses an unknown client.
create function portal.admin_set_client_archived(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  archive boolean := (p ->> 'archived')::boolean;
begin
  update portal.organizations
     set archived_at = case when archive then now() else null end
   where id = org_id;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(org_id, (p ->> 'adminId')::uuid,
    case when archive then 'client_archived' else 'client_restored' end, 'organization', org_id);
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function portal.admin_set_client_archived(jsonb) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function portal.admin_set_client_archived(jsonb) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function portal.admin_set_client_archived(jsonb) to service_role;
  end if;
end
$$;
