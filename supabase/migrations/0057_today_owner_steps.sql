-- Today's "Do next" says what the owner has to do on a client's step (Phase 5 follow-up). Applied on UAT on 5 December 2026.
-- A client step shows on Today when it is the owner's turn: the owner has not added the link, has not listed the
-- documents needed, the step is the owner's own, or the client opened a link and the owner has to confirm it.
-- Until now the row showed only the step's title ("Pay the deposit invoice"), so it read as the client's task.
-- This replaces one function (crm_today) and adds one field, "reason", to each client step. No table or row changes.
--   reason: add_link | list_documents | confirm_done | owner_step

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
        'organizationId', o.id, 'organizationName', o.name,
        'reason', case
          when s.for_whom = 'owner' then 'owner_step'
          when s.type = 'external_link' and s.link is null then 'add_link'
          when s.type = 'upload_request' and not exists (select 1 from portal.upload_request_items i where i.step_id = s.id) then 'list_documents'
          when s.type = 'external_link' and s.client_opened_at is not null then 'confirm_done'
          else 'owner_step' end)
        order by s.due_at nulls last, o.name, s.sort_order)
      from portal.steps s
      join portal.projects pr on pr.id = s.project_id and pr.phase <> 'closed'
      join portal.organizations o on o.id = pr.organization_id
      where o.lifecycle = 'client' and o.archived_at is null
        and s.status = 'open' and portal.step_state(s) = 'waiting_on_owner'
    ), '[]'::jsonb)
  );
$$;

-- Same grants block as every earlier migration: only the API's service role may use these.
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
