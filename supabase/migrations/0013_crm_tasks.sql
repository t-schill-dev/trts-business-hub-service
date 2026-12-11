-- CRM: tasks for the Today page. A task is a follow-up with a title and an
-- optional due date, optionally tied to a contact. Same rules as the rest of
-- the portal: deny by default, only the API (service role) reads and writes,
-- and the write functions check the owner role again in the database.

create table portal.crm_tasks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references portal.organizations (id),
  title text not null check (length(trim(title)) between 1 and 300),
  due_on date,
  done_at timestamptz,
  created_by uuid references portal.admins (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index crm_tasks_open_idx on portal.crm_tasks (due_on) where done_at is null;
create index crm_tasks_org_idx on portal.crm_tasks (organization_id);
create trigger crm_tasks_touch before update on portal.crm_tasks
  for each row execute function portal.touch_updated_at();
alter table portal.crm_tasks enable row level security;

create function portal.crm_add_task(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org_id uuid := nullif(p ->> 'organizationId', '')::uuid;
  new_id uuid;
begin
  perform portal.require_owner(admin_id);
  if org_id is not null and not exists (select 1 from portal.organizations where id = org_id) then
    raise exception 'portal:not_found';
  end if;
  if length(trim(coalesce(p ->> 'title', ''))) = 0 then raise exception 'portal:invalid_input'; end if;
  insert into portal.crm_tasks (organization_id, title, due_on, created_by)
  values (org_id, trim(p ->> 'title'), (p ->> 'dueOn')::date, admin_id)
  returning id into new_id;
  if org_id is not null then
    perform portal.log_activity(org_id, admin_id, 'crm_task_added', 'organization', org_id);
  end if;
  return jsonb_build_object('id', new_id);
end;
$$;

create function portal.crm_set_task_done(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
begin
  perform portal.require_owner(admin_id);
  update portal.crm_tasks
     set done_at = case when (p ->> 'done')::boolean then portal.p_now(p) else null end
   where id = (p ->> 'taskId')::uuid;
  if not found then raise exception 'portal:not_found'; end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Open tasks (and tasks done in the last day, so a tap can be undone), with their
-- organization. Follow-ups are the open deals that have a follow-up date.
create function portal.crm_today(p jsonb) returns jsonb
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
    ), '[]'::jsonb)
  );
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
