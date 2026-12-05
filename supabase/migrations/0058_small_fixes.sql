-- Small fixes (0058). DRAFT until the owner approves; do not apply before then. Apply after 0057.
--  1. The default step templates carry the reminder switch: a new step copies reminder_days_before from its
--     template item (today every new step starts at 2). An optional step starts Off (null).
--  2. A step template item can start off ("starts_off"): the Add client wizard leaves it out unless ticked.
--     The optional Tally "Intake form" step (type external link) is that kind of item: off by default,
--     reminder Off, link empty (the owner pastes the client's Tally URL on the step, or sets a default link in
--     Settings > Default steps). If the list already has a Tally survey item, that one is reused and
--     switched to starts off with reminder Off, instead of adding a second.
--  3. One email to the owner when an approver decides with a comment. The comment trigger from 0055 would add
--     "wrote in a deliverable" to the decision alert; a trigger on decisions now sets that notice to email
--     "none" (the bell still shows it). Plain comments are unchanged.
-- No existing step changes. Replaces three functions (get and save default template, insert_steps).

alter table portal.step_template_items
  add column reminder_days_before integer default 2 check (reminder_days_before is null or reminder_days_before between 1 and 14),
  add column starts_off boolean not null default false;

-- An existing Tally survey item is the optional intake form: reuse it.
update portal.step_template_items
   set starts_off = true, reminder_days_before = null
 where type = 'external_link'
   and (default_link ilike 'https://tally.so/%' or title ilike '%survey%' or title ilike '%intake form%');

insert into portal.step_template_items (template_id, sort_order, type, for_whom, title, body, default_link, link_slot, reminder_days_before, starts_off)
select t.id,
       coalesce((select max(i.sort_order) from portal.step_template_items i where i.template_id = t.id), 0) + 1,
       'external_link', 'client_team', 'Intake form (optional)',
       'A short form about your project. It opens in a new tab and takes about 10 minutes. Answer what you can; you can skip any question.',
       null, null, null, true
  from portal.step_templates t
 where t.is_default and t.stage = 'onboarding' and t.active
   and not exists (select 1 from portal.step_template_items i
                    where i.template_id = t.id and i.type = 'external_link'
                      and (i.default_link ilike 'https://tally.so/%' or i.title ilike '%survey%' or i.title ilike '%intake form%'));

create or replace function portal.admin_get_default_template(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', t.id, 'name', t.name, 'stage', t.stage, 'updatedAt', t.updated_at,
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'type', i.type, 'forWhom', i.for_whom, 'title', i.title, 'body', i.body,
        'link', i.default_link, 'linkSlot', i.link_slot,
        'reminderDaysBefore', i.reminder_days_before, 'startsOff', i.starts_off) order by i.sort_order)
      from portal.step_template_items i where i.template_id = t.id), '[]'::jsonb))
  from portal.step_templates t
  where t.is_default and t.stage = coalesce(p ->> 'stage', 'onboarding') and t.active;
$$;

create or replace function portal.admin_save_default_template(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  tpl_id uuid;
  item jsonb;
  n integer := 0;
  days integer;
begin
  select id into tpl_id from portal.step_templates
   where is_default and stage = coalesce(p ->> 'stage', 'onboarding') and active
   for update;
  if not found then perform portal.err('not_found'); end if;
  if jsonb_typeof(p -> 'items') is distinct from 'array' or jsonb_array_length(p -> 'items') = 0 then
    perform portal.err('invalid_steps');
  end if;

  delete from portal.step_template_items i where i.template_id = tpl_id;
  for item in select value from jsonb_array_elements(p -> 'items') loop
    n := n + 1;
    days := case when item ? 'reminderDaysBefore' then nullif(item ->> 'reminderDaysBefore', '')::integer else 2 end;
    insert into portal.step_template_items
      (template_id, sort_order, type, for_whom, title, body, default_link, link_slot, reminder_days_before, starts_off)
    values (tpl_id, n, item ->> 'type', coalesce(item ->> 'forWhom', 'client_team'),
            item ->> 'title', coalesce(item ->> 'body', ''),
            nullif(trim(coalesce(item ->> 'link', '')), ''), item ->> 'linkSlot', days,
            coalesce((item ->> 'startsOff')::boolean, false));
  end loop;
  update portal.step_templates set updated_at = now() where id = tpl_id;
  perform portal.log_activity(null, (p ->> 'adminId')::uuid, 'template_saved', 'step_template', tpl_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- Same as 0021, plus the reminder switch copied from the list (absent = 2 days before, null = Off).
create or replace function portal.insert_steps(project uuid, items jsonb, at timestamptz default null) returns void
language plpgsql
set search_path = ''
as $$
declare
  item jsonb;
  n integer := 0;
  v_link text;
  v_type text;
  v_slot text;
  v_days integer;
  v_at timestamptz := coalesce(at, now());
begin
  if jsonb_typeof(items) is distinct from 'array' then
    perform portal.err('invalid_steps');
  end if;
  for item in select value from jsonb_array_elements(items) loop
    n := n + 1;
    v_type := item ->> 'type';
    v_slot := item ->> 'linkSlot';
    v_link := nullif(trim(coalesce(item ->> 'link', '')), '');
    v_days := case when item ? 'reminderDaysBefore' then nullif(item ->> 'reminderDaysBefore', '')::integer else 2 end;
    insert into portal.steps (project_id, type, for_whom, title, body, link, link_slot, sort_order,
                              status, completed_at, signing_provider, link_sent_at, reminder_days_before)
    values (
      project, v_type, coalesce(item ->> 'forWhom', 'client_team'), item ->> 'title',
      coalesce(item ->> 'body', ''), v_link, v_slot, n,
      case when v_type = 'info' then 'done' else 'open' end,
      case when v_type = 'info' then v_at end,
      case when v_slot = 'agreement' and v_link is not null
           then coalesce(item ->> 'signingProvider', 'pandadoc') end,
      case when v_slot = 'agreement' and v_link is not null then v_at end,
      v_days
    );
  end loop;

  update portal.steps k
     set unlocks_after_step_id = (
       select d.id from portal.steps d
        where d.project_id = project and d.link_slot = 'deposit_invoice'
        order by d.sort_order limit 1)
   where k.project_id = project and k.link_slot = 'kickoff';
end;
$$;

-- One email when the approver decides with a comment: the decision alert is it. The "wrote in a deliverable"
-- notice for that same comment keeps its bell entry but is not emailed.
create function portal.trg_decision_notice() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.comment_id is not null then
    update portal.notifications
       set email_state = 'none'
     where source_id = new.comment_id and event = 'comment_round' and recipient_admin_id is not null
       and email_state in ('pending', 'failed');
  end if;
  return new;
end;
$$;
create trigger notify_decision_quiet after insert on portal.decisions for each row execute function portal.trg_decision_notice();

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
