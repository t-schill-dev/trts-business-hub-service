-- Automations: simple WHEN / THEN rules (0059). DRAFT until the owner approves; do not apply before then.
-- Apply after 0058. Adds seven tables (settings, templates, rules, events, queue, log), one column, triggers
-- that record events, and the functions below. Replaces nothing; no existing row changes.
--
--  Shape: an event is recorded by a trigger when something happens (a lead moves to a stage, a call is booked,
--  a proposal is sent, a step is done, a deliverable is approved, a project is closed, an invoice is sent or
--  paid). Every 5 minutes the Worker pulls the new events, a pure function (src/lib/automationRules.ts) decides
--  which rules fire for which contact, and automation_enqueue stores them with their time (event time plus the
--  wait). automation_due claims what is due, and only inside 9:00 to 17:00 US Eastern on weekdays, the same
--  window as reminders. Tasks and bell notices are done inside the database; emails are sent by the Worker.
--
--  Safety:
--   - One email per rule per contact: run_key is unique, and the queue row id is the Resend idempotency key.
--   - Never email a contact marked do not contact (organizations.do_not_contact), checked when the rule is
--     matched and again when it is claimed.
--   - Never email a lead who has not reached out: a lead needs origin inbound or a booked call. Past clients and
--     clients are fine. So nothing here can send cold outreach.
--   - "Pause all automations" stops everything; events that happen while paused are not replayed later.
--   - A rule that is off, or archived, does nothing, even for work already queued.
--   - Templates and rules are owner only to change; the assistant can read. The log is append-only.
--   - Every new rule starts Off. The three starter rules are Off.

alter table portal.organizations add column do_not_contact boolean not null default false;

create table portal.automation_settings (
  id boolean primary key default true check (id),
  paused boolean not null default false,
  last_event_seq bigint not null default 0,
  updated_at timestamptz not null default now()
);
insert into portal.automation_settings default values;
alter table portal.automation_settings enable row level security;

create table portal.automation_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 120),
  subject text not null check (length(trim(subject)) between 1 and 200),
  body text not null check (length(trim(body)) between 1 and 4000),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger automation_templates_touch before update on portal.automation_templates
  for each row execute function portal.touch_updated_at();
alter table portal.automation_templates enable row level security;

create table portal.automation_rules (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 120),
  enabled boolean not null default false,
  trigger text not null check (trigger in ('lead_stage', 'call_booked', 'proposal_sent', 'step_done',
                                           'deliverable_approved', 'project_closed', 'invoice_sent', 'invoice_paid')),
  -- lead_stage only: which stage
  trigger_stage text check (trigger_stage is null or trigger_stage in
    ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent', 'won', 'nurture', 'lost')),
  -- days to wait. For a booked call, counted from the call itself.
  wait_days integer not null default 0 check (wait_days between 0 and 60),
  cond_lifecycle text check (cond_lifecycle is null or cond_lifecycle in ('lead', 'client')),
  cond_stage text check (cond_stage is null or cond_stage in
    ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent', 'won', 'nurture', 'lost')),
  cond_source text check (cond_source is null or length(cond_source) between 1 and 60),
  cond_tag text check (cond_tag is null or length(cond_tag) between 1 and 60),
  action text not null check (action in ('send_email', 'create_task', 'notify_owner')),
  template_id uuid references portal.automation_templates (id),
  task_title text check (task_title is null or length(trim(task_title)) between 1 and 200),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint rules_stage_only_for_stage_trigger check ((trigger = 'lead_stage') = (trigger_stage is not null)),
  constraint rules_email_needs_template check (action <> 'send_email' or template_id is not null),
  constraint rules_task_needs_title check (action <> 'create_task' or task_title is not null)
);
create trigger automation_rules_touch before update on portal.automation_rules
  for each row execute function portal.touch_updated_at();
alter table portal.automation_rules enable row level security;

-- What happened. Recorded by triggers, never edited. event_key makes the same event count once.
create table portal.automation_events (
  seq bigint generated always as identity primary key,
  kind text not null check (kind in ('lead_stage', 'call_booked', 'proposal_sent', 'step_done',
                                     'deliverable_approved', 'project_closed', 'invoice_sent', 'invoice_paid')),
  organization_id uuid not null references portal.organizations (id) on delete cascade,
  detail jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  event_key text not null unique
);
create trigger automation_events_append_only before update or delete on portal.automation_events
  for each row execute function portal.refuse_change();
alter table portal.automation_events enable row level security;

-- Work to do. The unique run_key is the once-only guarantee; the row id is the Resend idempotency key.
create table portal.automation_queue (
  id uuid primary key default gen_random_uuid(),
  rule_id uuid not null references portal.automation_rules (id),
  event_seq bigint not null references portal.automation_events (seq),
  organization_id uuid not null references portal.organizations (id) on delete cascade,
  run_key text not null unique,
  fire_at timestamptz not null,
  state text not null default 'queued' check (state in ('queued', 'sending', 'done', 'skipped', 'failed', 'gave_up')),
  tries integer not null default 0,
  claimed_at timestamptz,
  created_at timestamptz not null default now()
);
create index automation_queue_due_idx on portal.automation_queue (fire_at) where state in ('queued', 'failed', 'sending');
alter table portal.automation_queue enable row level security;

-- The run log: what fired, for whom, the result, when. Never edited or deleted. Holds no email text.
create table portal.automation_log (
  id bigint generated always as identity primary key,
  rule_id uuid references portal.automation_rules (id),
  rule_name text not null,
  organization_id uuid not null references portal.organizations (id) on delete cascade,
  organization_name text not null,
  trigger text not null,
  action text not null,
  result text not null check (result in ('sent', 'task_created', 'owner_notified', 'skipped', 'failed')),
  reason text check (reason is null or length(reason) <= 60),
  queue_id uuid,
  created_at timestamptz not null default now()
);
create index automation_log_recent_idx on portal.automation_log (created_at desc);
create trigger automation_log_append_only before update or delete on portal.automation_log
  for each row execute function portal.refuse_change();
alter table portal.automation_log enable row level security;

-- ---------------------------------------------------------------- recording events

create function portal.emit_automation_event(k text, org uuid, key text, detail jsonb, at timestamptz default null) returns void
language sql
set search_path = ''
as $$
  insert into portal.automation_events (kind, organization_id, detail, occurred_at, event_key)
  values (k, org, coalesce(detail, '{}'::jsonb), coalesce(at, now()), k || ':' || key)
  on conflict (event_key) do nothing;
$$;

create function portal.trg_auto_stage() returns trigger
language plpgsql
set search_path = ''
as $$
declare org uuid;
begin
  select organization_id into org from portal.crm_deals where id = new.deal_id;
  if org is not null and new.to_stage in ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent', 'won', 'nurture', 'lost') then
    perform portal.emit_automation_event('lead_stage', org, new.id::text, jsonb_build_object('stage', new.to_stage), new.created_at);
  end if;
  return new;
end;
$$;
create trigger automation_stage after insert on portal.crm_deal_stage_history for each row execute function portal.trg_auto_stage();

create function portal.trg_auto_booking() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'booked' then
    perform portal.emit_automation_event('call_booked', new.organization_id, new.uid, jsonb_build_object('startsAt', new.starts_at, 'bookingUid', new.uid));
  end if;
  return new;
end;
$$;
create trigger automation_booking after insert on portal.crm_bookings for each row execute function portal.trg_auto_booking();

create function portal.trg_auto_proposal() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.proposal_sent_at is not null and old.proposal_sent_at is null then
    perform portal.emit_automation_event('proposal_sent', new.organization_id,
      new.id::text || ':' || extract(epoch from new.proposal_sent_at)::bigint::text, '{}'::jsonb, new.proposal_sent_at);
  end if;
  return new;
end;
$$;
create trigger automation_proposal after update of proposal_sent_at on portal.crm_deals for each row execute function portal.trg_auto_proposal();

create function portal.trg_auto_step() returns trigger
language plpgsql
set search_path = ''
as $$
declare org uuid;
begin
  if new.status = 'done' and old.status is distinct from 'done' then
    select organization_id into org from portal.projects where id = new.project_id;
    if org is not null then perform portal.emit_automation_event('step_done', org, new.id::text, '{}'::jsonb); end if;
  end if;
  return new;
end;
$$;
create trigger automation_step after update of status on portal.steps for each row execute function portal.trg_auto_step();

create function portal.trg_auto_deliverable() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'approved' and old.status is distinct from 'approved' then
    perform portal.emit_automation_event('deliverable_approved', new.organization_id, new.id::text, '{}'::jsonb);
  end if;
  return new;
end;
$$;
create trigger automation_deliverable after update of status on portal.deliverables for each row execute function portal.trg_auto_deliverable();

create function portal.trg_auto_project() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.phase = 'closed' and old.phase is distinct from 'closed' then
    perform portal.emit_automation_event('project_closed', new.organization_id, new.id::text, '{}'::jsonb);
  end if;
  return new;
end;
$$;
create trigger automation_project after update of phase on portal.projects for each row execute function portal.trg_auto_project();

create function portal.trg_auto_invoice() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status in ('sent', 'paid') and (tg_op = 'INSERT' or old.status is distinct from new.status) then
    perform portal.emit_automation_event('invoice_' || new.status, new.organization_id, new.id::text, '{}'::jsonb);
  end if;
  return new;
end;
$$;
create trigger automation_invoice after insert or update of status on portal.invoices for each row execute function portal.trg_auto_invoice();

-- ---------------------------------------------------------------- helpers

-- Why this contact must not get an email, or null when it may. Used when matching and again when sending.
create function portal.automation_email_block(org uuid) returns text
language plpgsql
stable
set search_path = ''
as $$
declare o portal.organizations;
begin
  select * into o from portal.organizations where id = org;
  if not found then return 'no_contact'; end if;
  if o.do_not_contact then return 'do_not_contact'; end if;
  if o.lifecycle = 'lead' and o.origin is distinct from 'inbound'
     and not exists (select 1 from portal.crm_bookings b where b.organization_id = org) then
    return 'not_opted_in';
  end if;
  if portal.automation_recipient(org) ->> 'email' is null then return 'no_email'; end if;
  return null;
end;
$$;

-- Who an email goes to: the main contact of a lead, else the first active person of a client.
create function portal.automation_recipient(org uuid) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare r jsonb;
begin
  select jsonb_build_object('email', c.email, 'name', c.name) into r
    from portal.crm_contacts c where c.organization_id = org and c.email is not null
   order by c.is_main desc, c.created_at limit 1;
  if r is null then
    select jsonb_build_object('email', pe.email, 'name', pe.display_name) into r
      from portal.people pe where pe.organization_id = org and pe.active
     order by pe.created_at limit 1;
  end if;
  return coalesce(r, '{}'::jsonb);
end;
$$;

create function portal.automation_in_window(at_time timestamptz) returns boolean
language sql
immutable
set search_path = ''
as $$
  select extract(isodow from at_time at time zone 'America/New_York') <= 5
     and extract(hour from at_time at time zone 'America/New_York') >= 9
     and extract(hour from at_time at time zone 'America/New_York') < 17;
$$;

create function portal.automation_log_row(r portal.automation_rules, org uuid, res text, why text, q uuid) returns void
language sql
set search_path = ''
as $$
  insert into portal.automation_log (rule_id, rule_name, organization_id, organization_name, trigger, action, result, reason, queue_id)
  select r.id, r.name, org, o.name, r.trigger, r.action, res, why, q from portal.organizations o where o.id = org;
$$;

-- ---------------------------------------------------------------- the Worker's side

-- New events (at most 200) with the facts a rule can look at, and the rules that are on. When automations are
-- paused the events are passed over (not replayed later) and nothing is returned.
create function portal.automation_pull(p jsonb) returns jsonb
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
          'action', r.action))
        from portal.automation_rules r where r.enabled and r.archived_at is null), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
          'seq', e.seq, 'kind', e.kind, 'organizationId', e.organization_id, 'detail', e.detail, 'occurredAt', e.occurred_at,
          'contact', jsonb_build_object(
            'lifecycle', case when o.lifecycle = 'lead' then 'lead' else 'client' end,
            'stage', (select d.stage from portal.crm_deals d where d.organization_id = o.id order by d.created_at desc limit 1),
            'source', o.source, 'tags', to_jsonb(o.tags),
            'blockedReason', portal.automation_email_block(o.id))) order by e.seq)
        from portal.automation_events e join portal.organizations o on o.id = e.organization_id
       where e.seq > s.last_event_seq and e.seq <= top), '[]'::jsonb));
end;
$$;

-- Store what the pure function decided: items = [{ruleId, eventSeq, fireAt}], skipped = [{ruleId, eventSeq, reason}].
-- The cursor moves up in the same step, so a crash between pull and enqueue replays rather than loses.
create function portal.automation_enqueue(p jsonb) returns jsonb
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
     set last_event_seq = greatest(last_event_seq, coalesce((p ->> 'upToSeq')::bigint, 0)), updated_at = portal.p_now(p);
  return jsonb_build_object('queued', made);
end;
$$;

-- What is due now. Empty outside 9:00 to 17:00 US Eastern on weekdays, and while paused. Tasks and owner notices
-- are done here; emails are returned for the Worker (at most 25), already claimed. A stuck claim is retried after
-- 15 minutes, at most 3 tries.
create function portal.automation_due(p jsonb) returns jsonb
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
    why := null;
    if not r.enabled or r.archived_at is not null then why := 'rule_off';
    elsif ev.kind = 'call_booked' then
      -- the call must still be booked, and the wait counts from the call itself
      if not exists (select 1 from portal.crm_bookings b where b.uid = ev.detail ->> 'bookingUid' and b.status = 'booked') then why := 'call_cancelled';
      elsif (select b.starts_at from portal.crm_bookings b where b.uid = ev.detail ->> 'bookingUid') + make_interval(days => r.wait_days) > at_time then
        continue;
      end if;
    end if;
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

create function portal.automation_result(p jsonb) returns void
language plpgsql
set search_path = ''
as $$
declare
  q portal.automation_queue;
  r portal.automation_rules;
begin
  select * into q from portal.automation_queue where id = (p ->> 'queueId')::uuid for update;
  if not found or q.state <> 'sending' then return; end if;
  select * into r from portal.automation_rules where id = q.rule_id;
  if coalesce((p ->> 'sent')::boolean, false) then
    update portal.automation_queue set state = 'done' where id = q.id;
    perform portal.automation_log_row(r, q.organization_id, 'sent', null, q.id);
  elsif q.tries >= 3 then
    update portal.automation_queue set state = 'gave_up' where id = q.id;
    perform portal.automation_log_row(r, q.organization_id, 'failed', 'gave_up_after_3_tries', q.id);
  else
    update portal.automation_queue set state = 'failed' where id = q.id;
  end if;
end;
$$;

-- ---------------------------------------------------------------- the screen (owner changes, assistant reads)

create function portal.admin_automations(p jsonb) returns jsonb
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
          'templateName', t.name, 'taskTitle', r.task_title,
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

create function portal.admin_set_automations_paused(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare admin_id uuid := (p ->> 'adminId')::uuid;
begin
  perform portal.require_owner(admin_id);
  update portal.automation_settings set paused = coalesce((p ->> 'paused')::boolean, false), updated_at = portal.p_now(p);
  perform portal.log_activity(null, admin_id, case when (p ->> 'paused')::boolean then 'automations_paused' else 'automations_resumed' end, 'automation', null);
  return portal.admin_automations(p);
end;
$$;

create function portal.admin_save_automation_template(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  tid uuid := nullif(p ->> 'id', '')::uuid;
begin
  perform portal.require_owner(admin_id);
  if length(trim(coalesce(p ->> 'name', ''))) = 0 or length(trim(coalesce(p ->> 'subject', ''))) = 0 or length(trim(coalesce(p ->> 'body', ''))) = 0 then
    perform portal.err('invalid_input');
  end if;
  if tid is null then
    insert into portal.automation_templates (name, subject, body)
    values (trim(p ->> 'name'), trim(p ->> 'subject'), trim(p ->> 'body')) returning id into tid;
  else
    update portal.automation_templates set name = trim(p ->> 'name'), subject = trim(p ->> 'subject'), body = trim(p ->> 'body')
     where id = tid and archived_at is null;
    if not found then perform portal.err('not_found'); end if;
  end if;
  perform portal.log_activity(null, admin_id, 'automation_template_saved', 'automation_template', tid);
  return portal.admin_automations(p);
end;
$$;

create function portal.admin_archive_automation_template(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  tid uuid := (p ->> 'id')::uuid;
begin
  perform portal.require_owner(admin_id);
  if exists (select 1 from portal.automation_rules r where r.template_id = tid and r.archived_at is null) then perform portal.err('template_in_use'); end if;
  update portal.automation_templates set archived_at = portal.p_now(p) where id = tid and archived_at is null;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(null, admin_id, 'automation_template_removed', 'automation_template', tid);
  return portal.admin_automations(p);
end;
$$;

-- Create or change a rule. A new rule starts Off; changing a rule leaves its switch as it was.
create function portal.admin_save_automation_rule(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  rid uuid := nullif(p ->> 'id', '')::uuid;
  act text := p ->> 'action';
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
    update portal.automation_rules
       set name = trim(p ->> 'name'), trigger = p ->> 'trigger', trigger_stage = nullif(p ->> 'triggerStage', ''),
           wait_days = coalesce((p ->> 'waitDays')::integer, 0), cond_lifecycle = nullif(p ->> 'condLifecycle', ''),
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

create function portal.admin_set_automation_enabled(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  rid uuid := (p ->> 'id')::uuid;
  on_ boolean := coalesce((p ->> 'enabled')::boolean, false);
begin
  perform portal.require_owner(admin_id);
  update portal.automation_rules set enabled = on_ where id = rid and archived_at is null;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(null, admin_id, case when on_ then 'automation_rule_on' else 'automation_rule_off' end, 'automation_rule', rid);
  return portal.admin_automations(p);
end;
$$;

create function portal.admin_archive_automation_rule(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  rid uuid := (p ->> 'id')::uuid;
begin
  perform portal.require_owner(admin_id);
  update portal.automation_rules set archived_at = portal.p_now(p), enabled = false where id = rid and archived_at is null;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(null, admin_id, 'automation_rule_removed', 'automation_rule', rid);
  return portal.admin_automations(p);
end;
$$;

-- The "do not contact" mark on a contact. Owner only. Automations never email a marked contact.
create function portal.admin_set_do_not_contact(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  v boolean := coalesce((p ->> 'value')::boolean, false);
begin
  perform portal.require_owner(admin_id);
  update portal.organizations set do_not_contact = v where id = org;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(org, admin_id, case when v then 'do_not_contact_on' else 'do_not_contact_off' end, 'organization', org);
  return jsonb_build_object('doNotContact', v);
end;
$$;

-- Read the mark (the contact page shows it in words). Everyone on staff can read it.
create function portal.admin_get_do_not_contact(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return (select jsonb_build_object('doNotContact', o.do_not_contact) from portal.organizations o where o.id = (p ->> 'organizationId')::uuid);
end;
$$;

-- ---------------------------------------------------------------- the starter templates (all Off)

with t as (
  insert into portal.automation_templates (name, subject, body, created_at)
  select v.name, v.subject, v.body, now() - interval '1 hour' + v.n * interval '1 second' from (values
  (1, 'Follow-up after a discovery call', 'Thank you for our conversation',
   E'Hello {firstName},\n\nThank you for making time to talk with me. I enjoyed learning about {organization} and what you hope to do.\n\nThere is no rush, and nothing you need to do right now. If a question has come up since we spoke, or if it would help to have anything in writing, you can simply reply to this email.\n\nWhen you are ready, I can send a proposal. If now is not the right time, that is completely fine too.\n\nWarm regards,\n{ownerName}'),
  (2, 'Follow-up after a proposal is sent', 'Checking in about the proposal',
   E'Hello {firstName},\n\nI wanted to check in about the proposal I sent. Please take whatever time you need with it.\n\nIf anything is unclear, or you would like to change something, reply to this email and we can talk it through. A short call is also an option if that is easier.\n\nIf you have decided it is not the right fit, you are welcome to tell me. No explanation is needed.\n\nWarm regards,\n{ownerName}'),
  (3, 'Review request after a project closes', 'Would you be willing to share how it went?',
   E'Hello {firstName},\n\nThank you for the work we did together on your project with {organization}. I hope it has been useful to your team.\n\nIf you feel comfortable, I would value a few honest words about the experience: what worked, and what could be better. You are free to say no or to skip this. It will not change anything between us.\n\nYou can reply to this email with your thoughts, whenever it suits you.\n\nWarm regards,\n{ownerName}')
  ) as v (n, name, subject, body)
  returning id, name, created_at
)
insert into portal.automation_rules (name, enabled, trigger, wait_days, action, template_id, created_at)
select v.rule_name, false, v.trg, v.days, 'send_email', t.id, t.created_at
  from t join (values
    ('Follow-up after a discovery call', 'Follow up after a discovery call', 'call_booked', 1),
    ('Follow-up after a proposal is sent', 'Follow up after a proposal is sent', 'proposal_sent', 5),
    ('Review request after a project closes', 'Ask for a review after a project closes', 'project_closed', 7)
  ) as v (tpl_name, rule_name, trg, days) on v.tpl_name = t.name;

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
