-- Follow-up timing (0069). NOT applied yet: waits for the owner's decision card.
-- Apply after 0068. Plan: docs/client-portal-plan.md, addendum "December 7, 2026" (checklist items 18 and 19).
--
--  1. One place for every follow-up wait: portal.follow_up_timing (a default number of days per moment) and
--     portal.follow_up_overrides (a contact's own number, or "no follow-up", that beats the default).
--  2. Three new triggers for Automations: call_cancelled, call_missed, deal_quiet.
--  3. Rules point at their timing row (timing_key). A changed default or a reset also moves work that is waiting.
--  4. The fix: a rule's stage condition is checked again when the work is due, so a proposal check-in stops when
--     the deal has moved on. Rebooking stops when the contact has booked again. A quiet-deal task stops when the
--     deal is no longer quiet or has a follow-up date in the future.
--  5. Five new rules and two new emails, all Off.
--  6. The quiet-leads number (21 days) moves out of a fixed function into the timing table.
--
-- Nothing here is readable by a client: the tables have row level security on and no policy, and every function
-- is for the API's service role only (grants block at the end, as in every migration).

-- ---------------------------------------------------------------- the timing tables

create table portal.follow_up_timing (
  key text primary key check (key ~ '^[a-z_]{1,40}$'),
  label text not null check (length(label) between 1 and 120),
  what text not null check (length(what) between 1 and 200),
  days integer not null check (days between 0 and 60),
  factory_days integer not null check (factory_days between 0 and 60),
  sort integer not null,
  updated_at timestamptz not null default now()
);
create trigger follow_up_timing_touch before update on portal.follow_up_timing
  for each row execute function portal.touch_updated_at();
alter table portal.follow_up_timing enable row level security;

insert into portal.follow_up_timing (key, label, what, days, factory_days, sort) values
  ('call_thankyou',    'After a discovery call',               'Thank-you email, counted from the call',               1, 1, 1),
  ('proposal_checkin', 'Proposal sent, stage has not changed', 'Check-in email',                                       5, 5, 2),
  ('call_rebook',      'Call cancelled or marked as missed',   'Rebooking email, only if no new call is booked',       1, 1, 3),
  ('quiet_qualified',  'Qualified, nothing happening',         'Task on Today after this many quiet days',            14, 14, 4),
  ('quiet_proposal',   'Proposal sent, nothing happening',     'Task on Today after this many quiet days',             7, 7, 5),
  ('quiet_lead',       'New, Contacted or Call booked, quiet', 'Shown in the quiet-leads list after this many days',  21, 21, 6),
  ('review_request',   'Project closed: review request',       'Email asking how it went',                             7, 7, 7),
  ('referral_ask',     'Project closed: referral ask',         'Email asking if they know someone who could use help', 14, 14, 8);

create table portal.follow_up_overrides (
  organization_id uuid not null references portal.organizations (id) on delete cascade,
  key text not null references portal.follow_up_timing (key),
  days integer check (days is null or days between 0 and 60), -- null means no follow-up of this kind for this contact
  set_by uuid references portal.admins (id),
  set_at timestamptz not null default now(),
  primary key (organization_id, key)
);
alter table portal.follow_up_overrides enable row level security;

-- ---------------------------------------------------------------- widen Automations

alter table portal.automation_events drop constraint automation_events_kind_check;
alter table portal.automation_events add constraint automation_events_kind_check
  check (kind in ('lead_stage', 'call_booked', 'proposal_sent', 'step_done', 'deliverable_approved', 'project_closed',
                  'invoice_sent', 'invoice_paid', 'call_cancelled', 'call_missed', 'deal_quiet'));

alter table portal.automation_rules drop constraint automation_rules_trigger_check;
alter table portal.automation_rules add constraint automation_rules_trigger_check
  check (trigger in ('lead_stage', 'call_booked', 'proposal_sent', 'step_done', 'deliverable_approved', 'project_closed',
                     'invoice_sent', 'invoice_paid', 'call_cancelled', 'call_missed', 'deal_quiet'));

alter table portal.automation_rules drop constraint rules_stage_only_for_stage_trigger;
alter table portal.automation_rules add constraint rules_stage_only_for_stage_trigger
  check ((trigger in ('lead_stage', 'deal_quiet')) = (trigger_stage is not null));

alter table portal.automation_rules add column timing_key text references portal.follow_up_timing (key);

-- ---------------------------------------------------------------- the effective wait

-- The days that apply to one contact for one moment: the contact's own value if there is one (null means no
-- follow-up), else the default.
create function portal.follow_up_days(org uuid, k text) returns integer
language sql
stable
set search_path = ''
as $$
  select case
    when exists (select 1 from portal.follow_up_overrides v where v.organization_id = org and v.key = k)
      then (select v.days from portal.follow_up_overrides v where v.organization_id = org and v.key = k)
    else (select t.days from portal.follow_up_timing t where t.key = k)
  end;
$$;

-- Latest sign of life on a deal: a stage move, a timeline entry, or a booking (the same measure as quiet leads).
create function portal.deal_last_activity(deal uuid) returns timestamptz
language sql
stable
set search_path = ''
as $$
  select greatest(d.created_at,
                  coalesce((select max(h.created_at) from portal.crm_deal_stage_history h where h.deal_id = d.id), d.created_at),
                  coalesce((select max(t.created_at) from portal.crm_timeline t where t.organization_id = d.organization_id), d.created_at),
                  coalesce((select max(b.created_at) from portal.crm_bookings b where b.organization_id = d.organization_id), d.created_at))
    from portal.crm_deals d where d.id = deal;
$$;

-- Work that is waiting (queued, not yet claimed) for rules with this timing key gets its due time worked out again
-- from the current default and overrides. A contact set to "no follow-up" has the waiting item skipped and logged.
-- Quiet-deal rules are not waits, so they are left alone.
create function portal.follow_up_requeue(org uuid, k text) returns void
language plpgsql
set search_path = ''
as $$
declare
  q portal.automation_queue;
  r portal.automation_rules;
  ev portal.automation_events;
  d integer;
  base timestamptz;
begin
  for q in
    select qq.* from portal.automation_queue qq
      join portal.automation_rules rr on rr.id = qq.rule_id
     where qq.state = 'queued' and rr.timing_key = k and rr.trigger <> 'deal_quiet'
       and (org is null or qq.organization_id = org)
       for update of qq
  loop
    select * into r from portal.automation_rules where id = q.rule_id;
    select * into ev from portal.automation_events where seq = q.event_seq;
    d := portal.follow_up_days(q.organization_id, k);
    if d is null then
      update portal.automation_queue set state = 'skipped' where id = q.id;
      perform portal.automation_log_row(r, q.organization_id, 'skipped', 'no_follow_up', q.id);
    else
      base := case when ev.kind = 'call_booked'
                   then coalesce((select b.starts_at from portal.crm_bookings b where b.uid = ev.detail ->> 'bookingUid'), ev.occurred_at)
                   else ev.occurred_at end;
      update portal.automation_queue set fire_at = base + make_interval(days => d) where id = q.id;
    end if;
  end loop;
end;
$$;

-- ---------------------------------------------------------------- new events

-- A call that was booked is now cancelled (a reschedule also marks the old call cancelled; the rule skips it when
-- a new call is booked).
create function portal.trg_auto_booking_cancel() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'cancelled' and old.status = 'booked' then
    perform portal.emit_automation_event('call_cancelled', new.organization_id, new.uid,
      jsonb_build_object('startsAt', new.starts_at, 'bookingUid', new.uid));
  end if;
  return new;
end;
$$;
create trigger automation_booking_cancel after update of status on portal.crm_bookings
  for each row execute function portal.trg_auto_booking_cancel();

-- The owner presses "Call missed" on a contact.
create function portal.admin_mark_call_missed(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  at_time timestamptz := portal.p_now(p);
begin
  perform portal.require_owner(admin_id);
  if not exists (select 1 from portal.organizations o where o.id = org) then perform portal.err('not_found'); end if;
  perform portal.emit_automation_event('call_missed', org, org::text || ':' || extract(epoch from at_time)::bigint::text, '{}'::jsonb, at_time);
  insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
  values (org, 'note', 'Call marked as missed', admin_id);
  perform portal.log_activity(org, admin_id, 'call_marked_missed', 'organization', org);
  return jsonb_build_object('ok', true);
end;
$$;

-- Quiet deals: a Qualified or Proposal sent deal with no activity for its number of days (the contact's own number
-- if set, else the default) records one "deal_quiet" event per quiet period. It does nothing unless a rule for that
-- stage is On, and it skips a deal that has a follow-up date today or later, and a contact set to "no follow-up".
create function portal.automation_detect_quiet(p jsonb) returns integer
language plpgsql
set search_path = ''
as $$
declare
  at_time timestamptz := portal.p_now(p);
  today date := (at_time at time zone 'America/New_York')::date;
  d record;
  k text;
  days integer;
  made integer := 0;
begin
  for d in
    select dl.id as deal_id, dl.organization_id, dl.stage, dl.follow_up_on, portal.deal_last_activity(dl.id) as last_at
      from portal.crm_deals dl
      join portal.organizations o on o.id = dl.organization_id
     where dl.stage in ('in_conversation', 'proposal_sent') and o.lifecycle = 'lead' and o.archived_at is null
       and exists (select 1 from portal.automation_rules r
                    where r.enabled and r.archived_at is null and r.trigger = 'deal_quiet' and r.trigger_stage = dl.stage)
  loop
    k := case d.stage when 'in_conversation' then 'quiet_qualified' else 'quiet_proposal' end;
    days := portal.follow_up_days(d.organization_id, k);
    continue when days is null;
    continue when d.follow_up_on is not null and d.follow_up_on >= today;
    if d.last_at <= at_time - make_interval(days => days) then
      perform portal.emit_automation_event('deal_quiet', d.organization_id,
        d.deal_id::text || ':' || d.stage || ':' || extract(epoch from d.last_at)::bigint::text,
        jsonb_build_object('dealId', d.deal_id, 'stage', d.stage, 'key', k, 'lastActivityAt', d.last_at), at_time);
      made := made + 1;
    end if;
  end loop;
  return made;
end;
$$;

-- ---------------------------------------------------------------- the Worker's side, changed

-- Same as 0059, plus: each rule carries its timing key, and each event carries the contact's own timing numbers.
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
    update portal.automation_settings set last_event_seq = coalesce((select max(seq) from portal.automation_events), last_event_seq), updated_at = portal.p_now(p);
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

-- Same as 0059, plus the checks made again when the work is due (stage, rebooked, quiet deal, no follow-up).
create or replace function portal.automation_due(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  at_time timestamptz := portal.p_now(p);
  today date := (at_time at time zone 'America/New_York')::date;
  q portal.automation_queue;
  r portal.automation_rules;
  ev portal.automation_events;
  o portal.organizations;
  dl portal.crm_deals;
  why text;
  mail jsonb := '[]'::jsonb;
  who jsonb;
  tpl portal.automation_templates;
begin
  if portal.automation_in_window(at_time) is not true then return '[]'::jsonb; end if;
  if (select paused from portal.automation_settings) then return '[]'::jsonb; end if;
  -- anything that waited more than a week past its time is dropped rather than sent late
  update portal.automation_queue set state = 'skipped'
   where state in ('queued', 'failed') and fire_at < at_time - interval '7 days';

  for q in
    select * from portal.automation_queue
     where (state in ('queued', 'failed') or (state = 'sending' and claimed_at < at_time - interval '15 minutes'))
       and tries < 3 and fire_at <= at_time
     order by fire_at, id limit 50
     for update skip locked
  loop
    select * into r from portal.automation_rules where id = q.rule_id;
    select * into ev from portal.automation_events where seq = q.event_seq;
    select * into o from portal.organizations where id = q.organization_id;
    select * into dl from portal.crm_deals d where d.organization_id = q.organization_id order by d.created_at desc limit 1;
    why := null;
    if not r.enabled or r.archived_at is not null then why := 'rule_off';
    elsif ev.kind = 'call_booked' then
      -- the call must still be booked, and the wait counts from the call itself
      if not exists (select 1 from portal.crm_bookings b where b.uid = ev.detail ->> 'bookingUid' and b.status = 'booked') then why := 'call_cancelled';
      elsif (select b.starts_at from portal.crm_bookings b where b.uid = ev.detail ->> 'bookingUid') + make_interval(days => r.wait_days) > at_time then
        continue;
      end if;
    elsif ev.kind in ('call_cancelled', 'call_missed') then
      -- stop if the contact has booked a call again (this also covers a reschedule)
      if exists (select 1 from portal.crm_bookings b where b.organization_id = q.organization_id and b.status = 'booked' and b.starts_at > at_time) then why := 'already_rebooked'; end if;
    elsif ev.kind = 'deal_quiet' then
      -- the deal must still be in that stage, still quiet, and without a follow-up date set for later
      if dl.id is distinct from (ev.detail ->> 'dealId')::uuid or dl.stage is distinct from ev.detail ->> 'stage' then why := 'stage_changed';
      elsif portal.deal_last_activity(dl.id) > (ev.detail ->> 'lastActivityAt')::timestamptz then why := 'no_longer_quiet';
      elsif dl.follow_up_on is not null and dl.follow_up_on >= today then why := 'follow_up_date_set';
      end if;
    end if;
    -- a rule with a stage condition checks it again now, not only when the event was read
    if why is null and r.cond_stage is not null and r.cond_stage is distinct from dl.stage then why := 'stage_changed'; end if;
    -- a contact set to "no follow-up" for this moment
    if why is null and r.timing_key is not null and r.trigger <> 'deal_quiet' and portal.follow_up_days(q.organization_id, r.timing_key) is null then why := 'no_follow_up'; end if;
    if why is null and r.action = 'send_email' then why := portal.automation_email_block(q.organization_id); end if;
    if why is not null then
      update portal.automation_queue set state = 'skipped' where id = q.id;
      perform portal.automation_log_row(r, q.organization_id, 'skipped', why, q.id);
      continue;
    end if;

    if r.action = 'create_task' then
      insert into portal.crm_tasks (organization_id, title, due_on)
      values (q.organization_id, left(replace(r.task_title, '{organization}', o.name), 300), today);
      update portal.automation_queue set state = 'done', tries = tries + 1, claimed_at = at_time where id = q.id;
      perform portal.automation_log_row(r, q.organization_id, 'task_created', null, q.id);
    elsif r.action = 'notify_owner' then
      perform portal.notify_owners(q.organization_id, 'automation', left('Automation: ' || r.name || ' (' || o.name || ')', 200), q.id);
      update portal.automation_queue set state = 'done', tries = tries + 1, claimed_at = at_time where id = q.id;
      perform portal.automation_log_row(r, q.organization_id, 'owner_notified', null, q.id);
    else
      if jsonb_array_length(mail) >= 25 then continue; end if;
      select * into tpl from portal.automation_templates where id = r.template_id;
      who := portal.automation_recipient(q.organization_id);
      update portal.automation_queue set state = 'sending', tries = tries + 1, claimed_at = at_time where id = q.id;
      mail := mail || jsonb_build_object(
        'id', q.id, 'toEmail', who ->> 'email', 'toName', who ->> 'name', 'organizationName', o.name,
        'subject', tpl.subject, 'body', tpl.body);
    end if;
  end loop;
  return mail;
end;
$$;

-- A rule with a timing key keeps the number in the timing list. Saving it from the Automations screen cannot
-- change that number; a rule the owner builds without a key keeps its own, as before.
create or replace function portal.admin_save_automation_rule(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  rid uuid := nullif(p ->> 'id', '')::uuid;
  act text := p ->> 'action';
  existing portal.automation_rules;
begin
  perform portal.require_owner(admin_id);
  if act = 'send_email' and not exists (select 1 from portal.automation_templates t where t.id = nullif(p ->> 'templateId', '')::uuid and t.archived_at is null) then
    perform portal.err('invalid_input');
  end if;
  if rid is null then
    insert into portal.automation_rules (name, trigger, trigger_stage, wait_days, cond_lifecycle, cond_stage, cond_source, cond_tag, action, template_id, task_title)
    values (trim(p ->> 'name'), p ->> 'trigger', nullif(p ->> 'triggerStage', ''), coalesce((p ->> 'waitDays')::integer, 0),
            nullif(p ->> 'condLifecycle', ''), nullif(p ->> 'condStage', ''), nullif(trim(coalesce(p ->> 'condSource', '')), ''), nullif(trim(coalesce(p ->> 'condTag', '')), ''),
            act, case when act = 'send_email' then (p ->> 'templateId')::uuid end,
            case when act = 'create_task' then trim(p ->> 'taskTitle') end)
    returning id into rid;
  else
    select * into existing from portal.automation_rules where id = rid and archived_at is null;
    if not found then perform portal.err('not_found'); end if;
    update portal.automation_rules
       set name = trim(p ->> 'name'),
           -- the moment and the wait of a rule with a timing key are not edited here
           trigger = case when existing.timing_key is null then p ->> 'trigger' else existing.trigger end,
           trigger_stage = case when existing.timing_key is null then nullif(p ->> 'triggerStage', '') else existing.trigger_stage end,
           wait_days = case when existing.timing_key is null then coalesce((p ->> 'waitDays')::integer, 0) else existing.wait_days end,
           cond_lifecycle = nullif(p ->> 'condLifecycle', ''),
           cond_stage = nullif(p ->> 'condStage', ''), cond_source = nullif(trim(coalesce(p ->> 'condSource', '')), ''),
           cond_tag = nullif(trim(coalesce(p ->> 'condTag', '')), ''), action = act,
           template_id = case when act = 'send_email' then (p ->> 'templateId')::uuid end,
           task_title = case when act = 'create_task' then trim(p ->> 'taskTitle') end
     where id = rid and archived_at is null;
  end if;
  perform portal.log_activity(null, admin_id, 'automation_rule_saved', 'automation_rule', rid);
  return portal.admin_automations(p);
end;
$$;

-- The Automations screen gains each rule's timing key (so it can say "uses the default timing").
create or replace function portal.admin_automations(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object(
    'paused', (select paused from portal.automation_settings),
    'rules', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', r.id, 'name', r.name, 'enabled', r.enabled, 'trigger', r.trigger, 'triggerStage', r.trigger_stage,
          'waitDays', r.wait_days, 'condLifecycle', r.cond_lifecycle, 'condStage', r.cond_stage,
          'condSource', r.cond_source, 'condTag', r.cond_tag, 'action', r.action, 'templateId', r.template_id,
          'templateName', t.name, 'taskTitle', r.task_title, 'timingKey', r.timing_key,
          'lastRunAt', (select max(l.created_at) from portal.automation_log l where l.rule_id = r.id))
        order by r.created_at, r.id)
        from portal.automation_rules r left join portal.automation_templates t on t.id = r.template_id
       where r.archived_at is null), '[]'::jsonb),
    'templates', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'subject', t.subject, 'body', t.body,
          'usedBy', (select count(*) from portal.automation_rules r where r.template_id = t.id and r.archived_at is null))
        order by t.created_at, t.id)
        from portal.automation_templates t where t.archived_at is null), '[]'::jsonb),
    'log', coalesce((
      select jsonb_agg(jsonb_build_object('id', x.id, 'ruleName', x.rule_name, 'organizationId', x.organization_id,
          'contact', x.organization_name, 'trigger', x.trigger, 'action', x.action, 'result', x.result, 'reason', x.reason, 'at', x.created_at)
        order by x.id desc)
        from (select * from portal.automation_log order by id desc limit 100) x), '[]'::jsonb));
end;
$$;

-- ---------------------------------------------------------------- the Settings > Follow-up timing screen

create function portal.follow_up_screen() returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'timings', coalesce((
      select jsonb_agg(jsonb_build_object(
          'key', t.key, 'label', t.label, 'what', t.what, 'days', t.days, 'factoryDays', t.factory_days,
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

create function portal.admin_follow_up_timing(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return portal.follow_up_screen();
end;
$$;

-- Change one default. Owner only. Waiting work and the rules' own wait move with it.
create function portal.admin_set_follow_up_default(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  k text := p ->> 'key';
  d integer := (p ->> 'days')::integer;
begin
  perform portal.require_owner(admin_id);
  if d is null or d < 0 or d > 60 then perform portal.err('invalid_input'); end if;
  update portal.follow_up_timing set days = d where key = k;
  if not found then perform portal.err('not_found'); end if;
  update portal.automation_rules set wait_days = d where timing_key = k and trigger <> 'deal_quiet';
  perform portal.follow_up_requeue(null, k);
  perform portal.log_activity(null, admin_id, 'follow_up_default_set', 'follow_up', null, jsonb_build_object('key', k, 'days', d));
  return portal.follow_up_screen();
end;
$$;

-- Put one default back to the standard number it shipped with.
create function portal.admin_reset_follow_up_default(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  k text := p ->> 'key';
  d integer;
begin
  perform portal.require_owner(admin_id);
  select factory_days into d from portal.follow_up_timing where key = k;
  if not found then perform portal.err('not_found'); end if;
  return portal.admin_set_follow_up_default(jsonb_set(p, '{days}', to_jsonb(d)));
end;
$$;

-- ---------------------------------------------------------------- one contact's own timing

create function portal.contact_follow_up_card(org uuid) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('moments', coalesce((
    select jsonb_agg(jsonb_build_object(
        'key', t.key, 'label', t.label, 'what', t.what, 'defaultDays', t.days,
        'custom', v.key is not null, 'days', case when v.key is not null then v.days else t.days end,
        'none', v.key is not null and v.days is null)
      order by t.sort)
      from portal.follow_up_timing t
      left join portal.follow_up_overrides v on v.organization_id = org and v.key = t.key), '[]'::jsonb));
$$;

create function portal.admin_contact_follow_up(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare org uuid := (p ->> 'organizationId')::uuid;
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  if not exists (select 1 from portal.organizations o where o.id = org) then perform portal.err('not_found'); end if;
  return portal.contact_follow_up_card(org);
end;
$$;

-- A contact's own number for one moment (mode custom, days 0 to 60) or "no follow-up" (mode none). Owner only.
create function portal.admin_set_contact_follow_up(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  k text := p ->> 'key';
  m text := p ->> 'mode';
  d integer;
begin
  perform portal.require_owner(admin_id);
  if not exists (select 1 from portal.organizations o where o.id = org) then perform portal.err('not_found'); end if;
  if not exists (select 1 from portal.follow_up_timing t where t.key = k) then perform portal.err('not_found'); end if;
  if m = 'none' then d := null;
  elsif m = 'custom' then
    d := (p ->> 'days')::integer;
    if d is null or d < 0 or d > 60 then perform portal.err('invalid_input'); end if;
  else perform portal.err('invalid_input');
  end if;
  insert into portal.follow_up_overrides (organization_id, key, days, set_by, set_at)
  values (org, k, d, admin_id, portal.p_now(p))
  on conflict (organization_id, key) do update set days = excluded.days, set_by = excluded.set_by, set_at = excluded.set_at;
  perform portal.follow_up_requeue(org, k);
  perform portal.log_activity(org, admin_id, 'follow_up_custom_set', 'follow_up', null, jsonb_build_object('key', k, 'days', d));
  return portal.contact_follow_up_card(org);
end;
$$;

-- Back to the default: one moment (key given) or every moment for this contact (no key). Owner only.
create function portal.admin_reset_contact_follow_up(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  k text := nullif(p ->> 'key', '');
  gone text[];
  x text;
begin
  perform portal.require_owner(admin_id);
  if not exists (select 1 from portal.organizations o where o.id = org) then perform portal.err('not_found'); end if;
  with d as (delete from portal.follow_up_overrides where organization_id = org and (k is null or key = k) returning key)
  select coalesce(array_agg(key), '{}') into gone from d;
  foreach x in array gone loop perform portal.follow_up_requeue(org, x); end loop;
  perform portal.log_activity(org, admin_id, 'follow_up_custom_reset', 'follow_up', null, jsonb_build_object('key', k, 'count', cardinality(gone)));
  return portal.contact_follow_up_card(org);
end;
$$;

-- "Reset all to default": every contact's own numbers are removed. Owner only.
create function portal.admin_reset_all_follow_up(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  gone text[];
  x text;
begin
  perform portal.require_owner(admin_id);
  with d as (delete from portal.follow_up_overrides returning key)
  select coalesce(array_agg(distinct key), '{}') into gone from d;
  foreach x in array gone loop perform portal.follow_up_requeue(null, x); end loop;
  perform portal.log_activity(null, admin_id, 'follow_up_custom_reset_all', 'follow_up', null, jsonb_build_object('keys', cardinality(gone)));
  return portal.follow_up_screen();
end;
$$;

-- ---------------------------------------------------------------- quiet leads read the timing table

create or replace function portal.crm_pipeline_settings(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('newLimit', 25, 'contactedLimit', 25, 'cardsPerColumn', 8,
                            'quietDays', (select t.days from portal.follow_up_timing t where t.key = 'quiet_lead'));
$$;

create or replace function portal.crm_quiet_leads(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with q as (
    select d.id as deal_id, o.id as organization_id, o.name, d.stage, c.name as contact_name,
           greatest(d.created_at,
                    coalesce((select max(h.created_at) from portal.crm_deal_stage_history h where h.deal_id = d.id), d.created_at),
                    coalesce((select max(t.created_at) from portal.crm_timeline t where t.organization_id = o.id), d.created_at),
                    coalesce((select max(b.created_at) from portal.crm_bookings b where b.organization_id = o.id), d.created_at)) as last_at
      from portal.crm_deals d
      join portal.organizations o on o.id = d.organization_id
      left join lateral (
        select x.name from portal.crm_contacts x where x.organization_id = o.id order by x.is_main desc, x.created_at limit 1
      ) c on true
     where d.stage in ('to_contact', 'contacted', 'meeting_scheduled')
       and o.lifecycle = 'lead' and o.archived_at is null
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'dealId', q.deal_id, 'organizationId', q.organization_id, 'organizationName', q.name, 'stage', q.stage,
      'contactName', q.contact_name, 'lastActivityAt', q.last_at,
      'daysQuiet', floor(extract(epoch from (portal.p_now(p) - q.last_at)) / 86400)::integer)
    order by q.last_at), '[]'::jsonb)
  from (select * from q
         -- a number in the request wins; else the contact's own number or the default (no follow-up hides the lead)
         where q.last_at <= portal.p_now(p) - make_interval(days => coalesce(nullif(p ->> 'days', '')::integer, portal.follow_up_days(q.organization_id, 'quiet_lead')))
         order by q.last_at limit 500) q;
$$;

-- ---------------------------------------------------------------- new emails and rules (all Off) and the old rules' keys

insert into portal.automation_templates (name, subject, body, created_at) values
  ('Rebooking after a call that did not happen', 'Would you like to find another time?',
   E'Hello {firstName},\n\nWe did not manage to connect for our call. That happens, and it is completely fine.\n\nIf you would still like to talk, you can pick a new time that suits you on my calendar. If now is not the right moment, you do not need to do anything.\n\nWarm regards,\n{ownerName}',
   now() - interval '2 minutes'),
  ('Referral ask after a project closes', 'Do you know anyone who could use a hand?',
   E'Hello {firstName},\n\nI hope the work we did together is still serving {organization} well.\n\nIf you know someone who could use help with training, I would be glad to hear about it. There is no obligation and nothing you need to do. If nobody comes to mind, that is completely fine.\n\nWarm regards,\n{ownerName}',
   now() - interval '1 minute');

insert into portal.automation_rules (name, enabled, trigger, trigger_stage, wait_days, action, template_id, task_title, timing_key, created_at)
select v.name, false, v.trg, v.stg, v.days, v.act,
       (select t.id from portal.automation_templates t where t.name = v.tpl),
       v.task, v.tkey, now() - interval '30 minutes' + v.n * interval '1 second'
  from (values
    (1, 'Rebook after a cancelled call',          'call_cancelled', null,             1,  'send_email',  'Rebooking after a call that did not happen', null, 'call_rebook'),
    (2, 'Rebook after a missed call',             'call_missed',    null,             1,  'send_email',  'Rebooking after a call that did not happen', null, 'call_rebook'),
    (3, 'Task when a Qualified deal goes quiet',  'deal_quiet',     'in_conversation', 0, 'create_task', null, 'Follow up with {organization}', 'quiet_qualified'),
    (4, 'Task when a Proposal goes quiet',        'deal_quiet',     'proposal_sent',   0, 'create_task', null, 'Follow up with {organization}', 'quiet_proposal'),
    (5, 'Ask for a referral after a project closes', 'project_closed', null,         14, 'send_email',  'Referral ask after a project closes', null, 'referral_ask')
  ) as v (n, name, trg, stg, days, act, tpl, task, tkey);

-- The three starter rules from 0059 now follow the timing list. The proposal check-in also stops when the deal has moved on.
update portal.automation_rules set timing_key = 'call_thankyou' where name = 'Follow up after a discovery call' and timing_key is null;
update portal.automation_rules set timing_key = 'proposal_checkin', cond_stage = 'proposal_sent' where name = 'Follow up after a proposal is sent' and timing_key is null;
update portal.automation_rules set timing_key = 'review_request' where name = 'Ask for a review after a project closes' and timing_key is null;
update portal.automation_rules r set wait_days = t.days from portal.follow_up_timing t
 where r.timing_key = t.key and r.trigger <> 'deal_quiet' and r.wait_days is distinct from t.days;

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
