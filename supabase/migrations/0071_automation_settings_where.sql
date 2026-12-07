-- Automations settings updates need a WHERE clause (0071).
-- Supabase's API layer refuses an UPDATE without WHERE (pg-safeupdate, error 21000), so every cron run failed at
-- automation_enqueue and the "Pause automations" switch could not save. The settings table has one row
-- (id is always true), so "where id" changes nothing else. Bodies are otherwise identical to 0069 and 0059.
-- No data changes. Safe to apply more than once.

create or replace function portal.automation_pull(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  s portal.automation_settings;
  top bigint;
begin
  select * into s from portal.automation_settings for update;
  if s.paused then
    update portal.automation_settings set last_event_seq = coalesce((select max(seq) from portal.automation_events), last_event_seq), updated_at = portal.p_now(p) where id;
    return jsonb_build_object('upToSeq', 0, 'events', '[]'::jsonb, 'rules', '[]'::jsonb);
  end if;
  select max(seq) into top from (select seq from portal.automation_events where seq > s.last_event_seq order by seq limit 200) x;
  return jsonb_build_object(
    'upToSeq', coalesce(top, 0),
    'rules', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', r.id, 'trigger', r.trigger, 'triggerStage', r.trigger_stage, 'waitDays', r.wait_days,
          'condLifecycle', r.cond_lifecycle, 'condStage', r.cond_stage, 'condSource', r.cond_source, 'condTag', r.cond_tag,
          'action', r.action, 'timingKey', r.timing_key))
        from portal.automation_rules r where r.enabled and r.archived_at is null), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
          'seq', e.seq, 'kind', e.kind, 'organizationId', e.organization_id, 'detail', e.detail, 'occurredAt', e.occurred_at,
          'contact', jsonb_build_object(
            'lifecycle', case when o.lifecycle = 'lead' then 'lead' else 'client' end,
            'stage', (select d.stage from portal.crm_deals d where d.organization_id = o.id order by d.created_at desc limit 1),
            'source', o.source, 'tags', to_jsonb(o.tags),
            'blockedReason', portal.automation_email_block(o.id),
            'timing', coalesce((select jsonb_object_agg(v.key, v.days) from portal.follow_up_overrides v where v.organization_id = o.id), '{}'::jsonb))) order by e.seq)
        from portal.automation_events e join portal.organizations o on o.id = e.organization_id
       where e.seq > s.last_event_seq and e.seq <= top), '[]'::jsonb));
end;
$$;

create or replace function portal.automation_enqueue(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  it jsonb;
  r portal.automation_rules;
  ev portal.automation_events;
  key text;
  qid uuid;
  made integer := 0;
begin
  for it in select value from jsonb_array_elements(coalesce(p -> 'items', '[]'::jsonb)) loop
    select * into r from portal.automation_rules where id = (it ->> 'ruleId')::uuid and enabled and archived_at is null;
    select * into ev from portal.automation_events where seq = (it ->> 'eventSeq')::bigint;
    continue when r.id is null or ev.seq is null;
    key := case when r.action = 'send_email' then 'email:' || r.id::text || ':' || ev.organization_id::text
                else 'event:' || r.id::text || ':' || ev.seq::text end;
    insert into portal.automation_queue (rule_id, event_seq, organization_id, run_key, fire_at)
    values (r.id, ev.seq, ev.organization_id, key, (it ->> 'fireAt')::timestamptz)
    on conflict (run_key) do nothing
    returning id into qid;
    if qid is not null then made := made + 1;
    else perform portal.automation_log_row(r, ev.organization_id, 'skipped', 'already_done', null);
    end if;
    qid := null;
  end loop;
  for it in select value from jsonb_array_elements(coalesce(p -> 'skipped', '[]'::jsonb)) loop
    select * into r from portal.automation_rules where id = (it ->> 'ruleId')::uuid;
    select * into ev from portal.automation_events where seq = (it ->> 'eventSeq')::bigint;
    continue when r.id is null or ev.seq is null;
    perform portal.automation_log_row(r, ev.organization_id, 'skipped', left(it ->> 'reason', 60), null);
  end loop;
  update portal.automation_settings
     set last_event_seq = greatest(last_event_seq, coalesce((p ->> 'upToSeq')::bigint, 0)), updated_at = portal.p_now(p) where id;
  return jsonb_build_object('queued', made);
end;
$$;

create or replace function portal.admin_set_automations_paused(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare admin_id uuid := (p ->> 'adminId')::uuid;
begin
  perform portal.require_owner(admin_id);
  update portal.automation_settings set paused = coalesce((p ->> 'paused')::boolean, false), updated_at = portal.p_now(p) where id;
  perform portal.log_activity(null, admin_id, case when (p ->> 'paused')::boolean then 'automations_paused' else 'automations_resumed' end, 'automation', null);
  return portal.admin_automations(p);
end;
$$;
