-- Rule timing choice (0070). NOT applied yet: waits for the owner's decision card.
-- Apply after 0069. Each rule now chooses its wait: a row of the follow-up timing list (so the number is set in one
-- place, and a contact can have their own), or its own number just for that rule.
--
--  1. follow_up_timing gets for_rules (false for the three "quiet" rows, which a detector counts, not a rule's wait)
--     and custom (rows the owner added; only these can be deleted, and only when no rule uses them).
--  2. admin_add_follow_up_timing and admin_delete_follow_up_timing.
--  3. admin_save_automation_rule takes timingKey. A rule with a key follows that row's days; a rule without one keeps
--     its own wait. The moment (trigger, stage) is always editable. "Goes quiet" rules keep the quiet row for their stage.
--  4. follow_up_screen and the rules answer say for_rules and custom.

alter table portal.follow_up_timing add column for_rules boolean not null default true;
alter table portal.follow_up_timing add column custom boolean not null default false;
alter table portal.follow_up_timing drop constraint follow_up_timing_key_check;
alter table portal.follow_up_timing add constraint follow_up_timing_key_check check (key ~ '^[a-z0-9_]{1,40}$');
update portal.follow_up_timing set for_rules = false where key in ('quiet_qualified', 'quiet_proposal', 'quiet_lead');

-- A new timing in the list. Its number is also its recommended number ("We recommend N days").
create function portal.admin_add_follow_up_timing(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  lbl text := trim(coalesce(p ->> 'label', ''));
  d integer := (p ->> 'days')::integer;
  k text;
begin
  perform portal.require_owner(admin_id);
  if length(lbl) < 1 or length(lbl) > 120 or d is null or d < 0 or d > 60 then perform portal.err('invalid_input'); end if;
  if exists (select 1 from portal.follow_up_timing t where lower(t.label) = lower(lbl)) then perform portal.err('invalid_input'); end if;
  k := 'own_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 12);
  insert into portal.follow_up_timing (key, label, what, days, factory_days, sort, for_rules, custom)
  values (k, lbl, 'Your own timing', d, d, (select coalesce(max(sort), 0) + 1 from portal.follow_up_timing), true, true);
  perform portal.log_activity(null, admin_id, 'follow_up_timing_added', 'follow_up', null, jsonb_build_object('key', k, 'days', d));
  return portal.follow_up_screen();
end;
$$;

-- Delete a timing the owner added. Refused while a rule uses it. Contacts' own numbers for it go with it.
create function portal.admin_delete_follow_up_timing(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  k text := p ->> 'key';
begin
  perform portal.require_owner(admin_id);
  if not exists (select 1 from portal.follow_up_timing t where t.key = k) then perform portal.err('not_found'); end if;
  if not exists (select 1 from portal.follow_up_timing t where t.key = k and t.custom) then perform portal.err('forbidden'); end if;
  if exists (select 1 from portal.automation_rules r where r.timing_key = k and r.archived_at is null) then perform portal.err('invalid_input'); end if;
  update portal.automation_rules set timing_key = null where timing_key = k; -- archived rules only
  delete from portal.follow_up_overrides where key = k;
  delete from portal.follow_up_timing where key = k;
  perform portal.log_activity(null, admin_id, 'follow_up_timing_deleted', 'follow_up', null, jsonb_build_object('key', k));
  return portal.follow_up_screen();
end;
$$;

create or replace function portal.admin_save_automation_rule(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  rid uuid := nullif(p ->> 'id', '')::uuid;
  act text := p ->> 'action';
  trg text := p ->> 'trigger';
  stg text := nullif(p ->> 'triggerStage', '');
  tk text := nullif(p ->> 'timingKey', '');
  wait integer := coalesce((p ->> 'waitDays')::integer, 0);
begin
  perform portal.require_owner(admin_id);
  if act = 'send_email' and not exists (select 1 from portal.automation_templates t where t.id = nullif(p ->> 'templateId', '')::uuid and t.archived_at is null) then
    perform portal.err('invalid_input');
  end if;
  if trg = 'deal_quiet' then
    -- the quiet days of a "goes quiet" rule come from the quiet row for its stage
    tk := case stg when 'in_conversation' then 'quiet_qualified' when 'proposal_sent' then 'quiet_proposal' else null end;
    if tk is null then perform portal.err('invalid_input'); end if;
    wait := 0;
  elsif tk is not null then
    select t.days into wait from portal.follow_up_timing t where t.key = tk and t.for_rules;
    if not found then perform portal.err('invalid_input'); end if;
  end if;
  if rid is null then
    insert into portal.automation_rules (name, trigger, trigger_stage, wait_days, timing_key, cond_lifecycle, cond_stage, cond_source, cond_tag, action, template_id, task_title)
    values (trim(p ->> 'name'), trg, stg, wait, tk,
            nullif(p ->> 'condLifecycle', ''), nullif(p ->> 'condStage', ''), nullif(trim(coalesce(p ->> 'condSource', '')), ''), nullif(trim(coalesce(p ->> 'condTag', '')), ''),
            act, case when act = 'send_email' then (p ->> 'templateId')::uuid end,
            case when act = 'create_task' then trim(p ->> 'taskTitle') end)
    returning id into rid;
  else
    update portal.automation_rules
       set name = trim(p ->> 'name'), trigger = trg, trigger_stage = stg, wait_days = wait, timing_key = tk,
           cond_lifecycle = nullif(p ->> 'condLifecycle', ''),
           cond_stage = nullif(p ->> 'condStage', ''), cond_source = nullif(trim(coalesce(p ->> 'condSource', '')), ''),
           cond_tag = nullif(trim(coalesce(p ->> 'condTag', '')), ''), action = act,
           template_id = case when act = 'send_email' then (p ->> 'templateId')::uuid end,
           task_title = case when act = 'create_task' then trim(p ->> 'taskTitle') end
     where id = rid and archived_at is null;
    if not found then perform portal.err('not_found'); end if;
  end if;
  perform portal.log_activity(null, admin_id, 'automation_rule_saved', 'automation_rule', rid);
  return portal.admin_automations(p);
end;
$$;

-- The Settings screen says which rows a rule may use and which the owner added.
create or replace function portal.follow_up_screen() returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'timings', coalesce((
      select jsonb_agg(jsonb_build_object(
          'key', t.key, 'label', t.label, 'what', t.what, 'days', t.days, 'factoryDays', t.factory_days,
          'forRules', t.for_rules, 'custom', t.custom,
          'rules', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'enabled', r.enabled) order by r.created_at, r.id)
                               from portal.automation_rules r where r.timing_key = t.key and r.archived_at is null), '[]'::jsonb))
        order by t.sort)
        from portal.follow_up_timing t), '[]'::jsonb),
    'overrides', coalesce((
      select jsonb_agg(jsonb_build_object(
          'organizationId', v.organization_id, 'contact', o.name, 'key', v.key, 'label', t.label,
          'days', v.days, 'defaultDays', t.days, 'setAt', v.set_at)
        order by o.name, t.sort)
        from portal.follow_up_overrides v
        join portal.organizations o on o.id = v.organization_id
        join portal.follow_up_timing t on t.key = v.key), '[]'::jsonb));
$$;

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
