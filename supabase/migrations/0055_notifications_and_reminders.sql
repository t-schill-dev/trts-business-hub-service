-- Notifications, the bell, one email per event, and reminders (Phase 7).
-- DRAFT until the owner approves; do not apply before then. Apply after 0054.
-- Adds four tables, three columns, triggers that write the notifications, and the functions below.
-- Replaces nothing; no existing row changes (the three new columns default to "2 days before").
--  - notifications: one row per person and event. The bell (clients) reads them; the Worker emails the
--    ones still pending, once, with the row id as the Resend idempotency key. A unique event_key
--    (event, source row, recipient) means the same event can never notify the same person twice.
--  - Notification titles and emails never hold comment text, requirement text or note text.
--  - The triggers watch the tables, so no earlier function changes: a round, an owner file, an invoice
--    sent or paid, a "This week" note, a comment from the owner (clients are told); a client upload, comment,
--    requirement, completed step or approved change request (the owner is told).
--  - reminders_sent: the unique key (kind, target, person, due date) is the once-only guarantee and the row id
--    is the Resend idempotency key. due_reminders(now) answers only 9:00 to 17:00 US Eastern, Monday to Friday.
--  - Reminders are skipped for a person with reminders_on off, an inactive person, an archived or closed
--    client or project, and anything done or decided. The owner is never emailed a reminder.
--  - 3 business days overdue: no email at all; admin_overdue_items lists them for the owner's list.
--  - Per item switch: reminder_days_before on steps, actions and deliverables (null = no reminder).

alter table portal.steps add column reminder_days_before integer default 2 check (reminder_days_before is null or reminder_days_before between 1 and 14);
alter table portal.actions add column reminder_days_before integer default 2 check (reminder_days_before is null or reminder_days_before between 1 and 14);
alter table portal.deliverables add column reminder_days_before integer default 2 check (reminder_days_before is null or reminder_days_before between 1 and 14);

create table portal.notifications (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  recipient_person_id uuid references portal.people (id),
  recipient_admin_id uuid references portal.admins (id),
  event text not null check (length(event) <= 40),
  title text not null check (length(title) between 1 and 200),
  -- a path inside the portal, never a full address
  link text not null check (link ~ '^/' and length(link) <= 200),
  source_id uuid,
  event_key text not null unique,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  email_state text not null default 'pending' check (email_state in ('pending', 'sending', 'sent', 'failed', 'gave_up', 'none')),
  email_tries integer not null default 0,
  email_claimed_at timestamptz,
  emailed_at timestamptz,
  constraint notifications_one_recipient check (num_nonnulls(recipient_person_id, recipient_admin_id) = 1)
);
create index notifications_person_idx on portal.notifications (recipient_person_id, created_at desc);
create index notifications_email_idx on portal.notifications (email_state, created_at);
alter table portal.notifications enable row level security;

create table portal.reminders_sent (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('step_due', 'round_due', 'action_due')),
  target_id uuid not null,
  person_id uuid not null references portal.people (id),
  due_on date not null,
  state text not null default 'sending' check (state in ('sending', 'sent', 'failed', 'gave_up')),
  tries integer not null default 1,
  claimed_at timestamptz not null default now(),
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  constraint reminders_once unique (kind, target_id, person_id, due_on)
);
alter table portal.reminders_sent enable row level security;

-- ------------------------------------------------------------------ helpers

create function portal.org_live(org uuid) returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from portal.organizations o where o.id = org and o.archived_at is null and o.status = 'active');
$$;

-- Tell every active person of a client (or just one) that something happened. Safe to call twice.
create function portal.notify_org(org uuid, ev text, ttl text, lnk text, src uuid, only_person uuid default null)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if not portal.org_live(org) then return; end if;
  insert into portal.notifications (organization_id, recipient_person_id, event, title, link, source_id, event_key, created_at)
  select org, pe.id, ev, ttl, lnk, src, ev || ':' || src::text || ':' || pe.id::text, now()
    from portal.people pe
   where pe.organization_id = org and pe.active and (only_person is null or pe.id = only_person)
  on conflict (event_key) do nothing;
end;
$$;

-- Tell the owner(s). Never client text: the title names the client and what happened.
create function portal.notify_owners(org uuid, ev text, ttl text, src uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  insert into portal.notifications (organization_id, recipient_admin_id, event, title, link, source_id, event_key, created_at)
  select org, a.id, ev, ttl, '/admin/contacts/' || org::text, src, ev || ':' || src::text || ':' || a.id::text, now()
    from portal.admins a
   where a.active and a.role = 'owner'
  on conflict (event_key) do nothing;
end;
$$;

create function portal.org_name(org uuid) returns text
language sql
stable
set search_path = ''
as $$
  select name from portal.organizations where id = org;
$$;

-- ---------------------------------------------------------------- the triggers

create function portal.trg_round_posted() returns trigger
language plpgsql
set search_path = ''
as $$
declare ttl text;
begin
  select 'A new round is ready to review: ' || d.title into ttl from portal.deliverables d where d.id = new.deliverable_id;
  perform portal.notify_org(new.organization_id, 'round_posted', ttl, '/project', new.id);
  return new;
end;
$$;
create trigger notify_round_posted after insert on portal.deliverable_rounds for each row execute function portal.trg_round_posted();

create function portal.trg_document_ready() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'ready' and (tg_op = 'INSERT' or old.status is distinct from 'ready') then
    if new.folder = 'from_client' then
      perform portal.notify_owners(new.organization_id, 'client_upload', portal.org_name(new.organization_id) || ' added a file', new.id);
    elsif new.purpose is distinct from 'invoice' then
      perform portal.notify_org(new.organization_id, 'file_added', 'A new file is in Files', '/files', new.id);
    end if;
  end if;
  return new;
end;
$$;
create trigger notify_document_ready after insert or update of status on portal.documents for each row execute function portal.trg_document_ready();

create function portal.trg_invoice_changed() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status in ('sent', 'paid') and (tg_op = 'INSERT' or old.status is distinct from new.status) then
    perform portal.notify_org(new.organization_id, 'invoice_' || new.status,
      case new.status when 'sent' then 'An invoice was sent: ' else 'An invoice is marked paid: ' end || new.label,
      '/project', new.id);
  end if;
  return new;
end;
$$;
create trigger notify_invoice_changed after insert or update of status on portal.invoices for each row execute function portal.trg_invoice_changed();

create function portal.trg_weekly_update() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform portal.notify_org(new.organization_id, 'weekly_update', 'There is a new note in This week', '/', new.id);
  return new;
end;
$$;
create trigger notify_weekly_update after insert on portal.weekly_updates for each row execute function portal.trg_weekly_update();

-- One comment is one event. The owner's comment tells the client team; a client's comment tells the owner.
create function portal.trg_comment() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  area text := tg_argv[0];
  lnk text := tg_argv[1];
  client_title text := tg_argv[2];
begin
  if new.author_admin_id is not null then
    perform portal.notify_org(new.organization_id, 'comment_' || tg_argv[3], client_title, lnk, new.id);
  else
    perform portal.notify_owners(new.organization_id, 'comment_' || tg_argv[3], portal.org_name(new.organization_id) || ' wrote in ' || area, new.id);
  end if;
  return new;
end;
$$;
create trigger notify_step_comment after insert on portal.step_comments for each row execute function portal.trg_comment('a step', '/getting-started', 'There is a new comment on a step', 'step');
create trigger notify_round_comment after insert on portal.round_comments for each row execute function portal.trg_comment('a deliverable', '/project', 'There is a new comment on a deliverable', 'round');
create trigger notify_requirement_comment after insert on portal.requirement_comments for each row execute function portal.trg_comment('a requirement', '/requirements', 'There is a new comment on a requirement', 'requirement');
create trigger notify_project_comment after insert on portal.project_comments for each row execute function portal.trg_comment('Messages', '/messages', 'There is a new message in Messages', 'message');

create function portal.trg_requirement() returns trigger
language plpgsql
set search_path = ''
as $$
declare approver uuid;
begin
  if tg_op = 'INSERT' then
    perform portal.notify_owners(new.organization_id, 'requirement_added', portal.org_name(new.organization_id) || ' added a requirement', new.id);
  else
    if new.status = 'change_request' and new.approved_at is null and old.status is distinct from 'change_request' then
      select approver_person_id into approver from portal.projects where id = new.project_id;
      if approver is not null then
        perform portal.notify_org(new.organization_id, 'change_request_waiting', 'A change request is waiting for your approval', '/requirements', new.id, approver);
      end if;
    end if;
    if new.approved_at is not null and old.approved_at is null then
      perform portal.notify_owners(new.organization_id, 'change_request_approved', portal.org_name(new.organization_id) || ' approved a change request', new.id);
    end if;
  end if;
  return new;
end;
$$;
create trigger notify_requirement after insert or update of status, approved_at on portal.requirements for each row execute function portal.trg_requirement();

create function portal.trg_step_done() returns trigger
language plpgsql
set search_path = ''
as $$
declare org uuid;
begin
  if new.status = 'done' and old.status is distinct from 'done' and new.completed_by is not null then
    select organization_id into org from portal.projects where id = new.project_id;
    perform portal.notify_owners(org, 'step_done', portal.org_name(org) || ' finished a step', new.id);
  end if;
  return new;
end;
$$;
create trigger notify_step_done after update of status on portal.steps for each row execute function portal.trg_step_done();

-- ---------------------------------------------------------------- the bell (clients)

create function portal.client_notifications(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare person uuid := (p ->> 'personId')::uuid;
begin
  if not exists (select 1 from portal.people where id = person and active) then perform portal.err('forbidden'); end if;
  return jsonb_build_object(
    'unread', (select count(*) from portal.notifications n where n.recipient_person_id = person and n.read_at is null and not portal.notification_hidden(n)),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object('id', x.id, 'event', x.event, 'title', x.title, 'link', x.link, 'createdAt', x.created_at, 'read', x.read_at is not null)
               order by x.created_at desc, x.id)
        from (select * from portal.notifications n
               where n.recipient_person_id = person and not portal.notification_hidden(n)
               order by n.created_at desc limit 50) x), '[]'::jsonb));
end;
$$;

-- A file notice is dropped when the file turned out to belong to a round (the round has its own notice).
create function portal.notification_hidden(n portal.notifications) returns boolean
language sql
stable
set search_path = ''
as $$
  select n.event = 'file_added' and exists (select 1 from portal.deliverable_rounds r where r.document_id = n.source_id);
$$;

-- Mark one notification (id) or all of this person's (no id) as read.
create function portal.client_read_notifications(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  one uuid := nullif(p ->> 'notificationId', '')::uuid;
begin
  if not exists (select 1 from portal.people where id = person and active) then perform portal.err('forbidden'); end if;
  update portal.notifications set read_at = portal.p_now(p)
   where recipient_person_id = person and read_at is null and (one is null or id = one);
  return portal.client_notifications(p);
end;
$$;

-- ---------------------------------------------------------------- event emails

-- Hand out the emails still to send (at most 25 a run) and mark them as being sent. A stuck "sending" row is
-- tried again after 15 minutes; after 3 tries it stops. A file notice waits 10 minutes, so a file that is part of a
-- round is not announced twice.
create function portal.notification_emails_due(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  at_time timestamptz := portal.p_now(p);
  result jsonb;
begin
  update portal.notifications n set email_state = 'none'
   where n.email_state = 'pending' and portal.notification_hidden(n);
  update portal.notifications n set email_state = 'none'
   where n.email_state in ('pending', 'failed')
     and ((n.recipient_person_id is not null and not exists (select 1 from portal.people pe where pe.id = n.recipient_person_id and pe.active))
       or (n.recipient_admin_id is not null and not exists (select 1 from portal.admins a where a.id = n.recipient_admin_id and a.active)));
  with picked as (
    select n.id from portal.notifications n
     where (n.email_state in ('pending', 'failed') or (n.email_state = 'sending' and n.email_claimed_at < at_time - interval '15 minutes'))
       and n.email_tries < 3
       and (n.event <> 'file_added' or n.created_at <= at_time - interval '10 minutes')
     order by n.created_at, n.id
     limit 25
     for update skip locked
  ), claimed as (
    update portal.notifications n
       set email_state = 'sending', email_tries = n.email_tries + 1, email_claimed_at = at_time
      from picked where n.id = picked.id
    returning n.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id, 'event', c.event, 'title', c.title, 'link', c.link,
           'toEmail', coalesce(pe.email, a.email), 'toName', nullif(pe.display_name, ''),
           'forOwner', c.recipient_admin_id is not null, 'organizationName', o.name)), '[]'::jsonb)
    into result
    from claimed c
    join portal.organizations o on o.id = c.organization_id
    left join portal.people pe on pe.id = c.recipient_person_id
    left join portal.admins a on a.id = c.recipient_admin_id;
  return result;
end;
$$;

create function portal.notification_email_result(p jsonb) returns void
language plpgsql
set search_path = ''
as $$
begin
  if coalesce((p ->> 'sent')::boolean, false) then
    update portal.notifications set email_state = 'sent', emailed_at = portal.p_now(p) where id = (p ->> 'notificationId')::uuid;
  else
    update portal.notifications
       set email_state = case when email_tries >= 3 then 'gave_up' else 'failed' end
     where id = (p ->> 'notificationId')::uuid;
  end if;
end;
$$;

-- ---------------------------------------------------------------- reminders

-- Business days (Monday to Friday) after a date, up to and including another.
create function portal.business_days_between(d_from date, d_to date) returns integer
language sql
immutable
set search_path = ''
as $$
  select count(*)::integer from generate_series(d_from + 1, d_to, interval '1 day') g where extract(isodow from g) < 6;
$$;

-- Everything that could be reminded today (US Eastern date): one row per item and person.
create function portal.reminder_candidates(today date)
returns table (kind text, target_id uuid, person_id uuid, due_on date, title text, since_on date, link text)
language sql
stable
set search_path = ''
as $$
  select 'step_due', s.id, pe.id, (s.due_at at time zone 'America/New_York')::date, s.title,
         (s.created_at at time zone 'America/New_York')::date, '/getting-started'
    from portal.steps s
    join portal.projects pr on pr.id = s.project_id
    join portal.people pe on pe.organization_id = pr.organization_id and pe.active and pe.reminders_on
   where s.status = 'open' and s.due_at is not null and s.reminder_days_before is not null and s.for_whom <> 'owner'
     and pr.phase <> 'closed' and portal.org_live(pr.organization_id)
     and (s.for_whom = 'client_team' or pe.id = pr.approver_person_id)
     and today >= (s.due_at at time zone 'America/New_York')::date - s.reminder_days_before
     and today <= (s.due_at at time zone 'America/New_York')::date
  union all
  select 'round_due', r.id, pe.id, r.due_on, d.title, (r.posted_at at time zone 'America/New_York')::date, '/project'
    from portal.deliverable_rounds r
    join portal.deliverables d on d.id = r.deliverable_id
    join portal.projects pr on pr.id = d.project_id
    join portal.people pe on pe.id = pr.approver_person_id and pe.active and pe.reminders_on
   where r.frozen_at is null and d.status = 'in_review' and d.reminder_days_before is not null
     and not exists (select 1 from portal.decisions x where x.round_id = r.id)
     and pr.phase <> 'closed' and portal.org_live(pr.organization_id)
     and today >= r.due_on - d.reminder_days_before and today <= r.due_on
  union all
  select 'action_due', a.id, pe.id, a.due_on, a.title, (a.created_at at time zone 'America/New_York')::date, '/actions'
    from portal.actions a
    join portal.people pe on pe.organization_id = a.organization_id and pe.active and pe.reminders_on
   where a.status = 'open' and a.due_on is not null and a.reminder_days_before is not null
     and portal.org_live(a.organization_id)
     and (a.project_id is null or exists (select 1 from portal.projects pr where pr.id = a.project_id and pr.phase <> 'closed'))
     and today >= a.due_on - a.reminder_days_before and today <= a.due_on;
$$;

-- The reminders due right now, claimed in the same step. Empty outside 9:00 to 17:00 US Eastern on weekdays.
create function portal.due_reminders(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  at_time timestamptz := portal.p_now(p);
  local_ts timestamp := at_time at time zone 'America/New_York';
  result jsonb;
begin
  if extract(isodow from local_ts) > 5 or extract(hour from local_ts) < 9 or extract(hour from local_ts) >= 17 then
    return '[]'::jsonb;
  end if;
  update portal.reminders_sent set state = 'gave_up' where state in ('failed', 'sending') and tries >= 3;
  -- retry the ones that failed or got stuck (at most 3 tries in all)
  update portal.reminders_sent rs
     set state = 'sending', tries = rs.tries + 1, claimed_at = at_time
   where (rs.state = 'failed' or (rs.state = 'sending' and rs.claimed_at < at_time - interval '15 minutes'))
     and rs.tries < 3
     and exists (select 1 from portal.reminder_candidates(local_ts::date) c
                  where c.kind = rs.kind and c.target_id = rs.target_id and c.person_id = rs.person_id and c.due_on = rs.due_on);
  -- new ones: the unique key makes sure each is claimed once, even if two runs overlap
  insert into portal.reminders_sent (kind, target_id, person_id, due_on, claimed_at)
  select c.kind, c.target_id, c.person_id, c.due_on, at_time from portal.reminder_candidates(local_ts::date) c
  on conflict on constraint reminders_once do nothing;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', rs.id, 'kind', rs.kind, 'toEmail', pe.email, 'toName', nullif(pe.display_name, ''),
           'title', c.title, 'dueOn', c.due_on, 'sinceOn', c.since_on, 'link', c.link) order by rs.created_at, rs.id), '[]'::jsonb)
    into result
    from portal.reminders_sent rs
    join portal.reminder_candidates(local_ts::date) c on c.kind = rs.kind and c.target_id = rs.target_id and c.person_id = rs.person_id and c.due_on = rs.due_on
    join portal.people pe on pe.id = rs.person_id
   where rs.state = 'sending' and rs.claimed_at = at_time;
  return result;
end;
$$;

create function portal.reminder_result(p jsonb) returns void
language plpgsql
set search_path = ''
as $$
declare rs portal.reminders_sent;
begin
  select * into rs from portal.reminders_sent where id = (p ->> 'reminderId')::uuid for update;
  if not found then return; end if;
  if coalesce((p ->> 'sent')::boolean, false) then
    update portal.reminders_sent set state = 'sent', sent_at = portal.p_now(p) where id = rs.id;
    insert into portal.activity_log (organization_id, actor_person_id, event, target_type, target_id, details)
    select pe.organization_id, null, 'reminder_sent', rs.kind, rs.target_id, jsonb_build_object('dueOn', rs.due_on)
      from portal.people pe where pe.id = rs.person_id;
  else
    update portal.reminders_sent set state = case when tries >= 3 then 'gave_up' else 'failed' end where id = rs.id;
  end if;
end;
$$;

-- Items 3 or more business days overdue, most overdue first: the owner's list, never an email to the client.
create function portal.admin_overdue_items(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  today date := (portal.p_now(p) at time zone 'America/New_York')::date;
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('items', coalesce((
    select jsonb_agg(jsonb_build_object(
             'kind', x.kind, 'targetId', x.target_id, 'organizationId', x.organization_id, 'organizationName', x.org_name,
             'title', x.title, 'dueOn', x.due_on, 'businessDaysOverdue', x.late)
             order by x.late desc, x.org_name, x.title)
      from (
        select 'step' as kind, s.id as target_id, o.id as organization_id, o.name as org_name, s.title,
               (s.due_at at time zone 'America/New_York')::date as due_on,
               portal.business_days_between((s.due_at at time zone 'America/New_York')::date, today) as late
          from portal.steps s join portal.projects pr on pr.id = s.project_id join portal.organizations o on o.id = pr.organization_id
         where s.status = 'open' and s.due_at is not null and pr.phase <> 'closed' and o.archived_at is null
        union all
        select 'action', a.id, o.id, o.name, a.title, a.due_on, portal.business_days_between(a.due_on, today)
          from portal.actions a join portal.organizations o on o.id = a.organization_id
         where a.status = 'open' and a.due_on is not null and o.archived_at is null
        union all
        select 'round', r.id, o.id, o.name, d.title, r.due_on, portal.business_days_between(r.due_on, today)
          from portal.deliverable_rounds r join portal.deliverables d on d.id = r.deliverable_id
          join portal.organizations o on o.id = r.organization_id
         where r.frozen_at is null and d.status = 'in_review' and o.archived_at is null
           and not exists (select 1 from portal.decisions x where x.round_id = r.id)
      ) x where x.late >= 3), '[]'::jsonb));
end;
$$;

-- ---------------------------------------------------------------- settings

create function portal.client_get_settings(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  return (select jsonb_build_object('remindersOn', pe.reminders_on) from portal.people pe where pe.id = (p ->> 'personId')::uuid and pe.active);
end;
$$;

create function portal.client_set_reminders(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare pe portal.people;
begin
  update portal.people set reminders_on = (p ->> 'on')::boolean, updated_at = portal.p_now(p)
   where id = (p ->> 'personId')::uuid and active returning * into pe;
  if not found then perform portal.err('forbidden'); end if;
  perform portal.log_person_activity(pe.organization_id, pe.id, 'reminders_setting', 'person', pe.id, jsonb_build_object('on', pe.reminders_on));
  return jsonb_build_object('remindersOn', pe.reminders_on);
end;
$$;

-- The owner's per-item switch: days before the due date, or none.
create function portal.admin_list_reminder_settings(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare org uuid := (p ->> 'organizationId')::uuid;
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('items', coalesce((
    select jsonb_agg(jsonb_build_object('kind', x.kind, 'id', x.id, 'title', x.title, 'dueOn', x.due_on, 'days', x.days) order by x.due_on, x.title)
      from (
        select 'step' as kind, s.id, s.title, (s.due_at at time zone 'America/New_York')::date as due_on, s.reminder_days_before as days
          from portal.steps s join portal.projects pr on pr.id = s.project_id
         where pr.organization_id = org and s.status = 'open' and s.due_at is not null and s.for_whom <> 'owner'
        union all
        select 'action', a.id, a.title, a.due_on, a.reminder_days_before from portal.actions a
         where a.organization_id = org and a.status = 'open' and a.due_on is not null
        union all
        select 'deliverable', d.id, d.title, (select max(r.due_on) from portal.deliverable_rounds r where r.deliverable_id = d.id), d.reminder_days_before
          from portal.deliverables d where d.organization_id = org and d.status = 'in_review'
      ) x), '[]'::jsonb));
end;
$$;

create function portal.admin_set_reminder_days(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  k text := p ->> 'kind';
  target uuid := (p ->> 'targetId')::uuid;
  days integer := nullif(p ->> 'days', '')::integer;
  org uuid;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  if days is not null and days not between 1 and 14 then perform portal.err('invalid_input'); end if;
  if k = 'step' then
    update portal.steps set reminder_days_before = days, updated_at = portal.p_now(p) where id = target;
    select pr.organization_id into org from portal.steps s join portal.projects pr on pr.id = s.project_id where s.id = target;
  elsif k = 'action' then
    update portal.actions set reminder_days_before = days where id = target;
    select organization_id into org from portal.actions where id = target;
  elsif k = 'deliverable' then
    update portal.deliverables set reminder_days_before = days, updated_at = portal.p_now(p) where id = target;
    select organization_id into org from portal.deliverables where id = target;
  else
    perform portal.err('invalid_input');
  end if;
  if org is null then perform portal.err('not_found'); end if;
  perform portal.log_activity(org, admin_id, 'reminder_setting', k, target, jsonb_build_object('days', days));
  return portal.admin_list_reminder_settings(jsonb_build_object('adminId', admin_id, 'organizationId', org));
end;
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
