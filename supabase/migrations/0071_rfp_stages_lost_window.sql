-- RFP label with its own stages, and a setting for how long Lost cards stay on the board (0069).
-- Apply after 0068. Nothing existing changes shape: two stage words are added, one settings column is added,
-- and three functions are replaced (crm_stage_label, crm_stage_category, crm_board, crm_move_stage, admin_automations).
--
--  RFP label: the contact tag "RFP" (any capitals). A contact with it uses its own four stages:
--   RFP applied, RFP expired, Won, Lost. A contact without it cannot use the two RFP stages.
--   Turning the label on moves an open deal to "RFP applied"; turning it off moves it back to "New".
--  Lost window: automation_settings.lost_keep_days (default 5, allowed 1 to 365). Lost cards and RFP expired
--   cards leave the board after that many days. Before this the number was 30 and written into the SQL.

alter table portal.crm_deals drop constraint crm_deals_stage_check;
alter table portal.crm_deals add constraint crm_deals_stage_check check (stage in
  ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent',
   'won', 'nurture', 'lost', 'rfp_applied', 'rfp_expired'));

alter table portal.automation_settings
  add column lost_keep_days integer not null default 5 check (lost_keep_days between 1 and 365);

-- Does this tag list carry the RFP label?
create function portal.tags_have_rfp(tags text[]) returns boolean
language sql
immutable
set search_path = ''
as $$
  select exists (select 1 from unnest(coalesce(tags, '{}')) t where lower(trim(t)) = 'rfp');
$$;

create or replace function portal.crm_stage_label(stage text) returns text
language sql
immutable
set search_path = ''
as $$
  select case stage
    when 'to_contact' then 'New' when 'contacted' then 'Contacted'
    when 'meeting_scheduled' then 'Call booked' when 'in_conversation' then 'Qualified'
    when 'proposal_sent' then 'Proposal sent' when 'won' then 'Won' when 'nurture' then 'Nurture'
    when 'rfp_applied' then 'RFP applied' when 'rfp_expired' then 'RFP expired'
    when 'partner_referral' then 'Partner / referral' else 'Lost' end;
$$;

-- An applied RFP is an open opportunity; an expired one counts as closed.
create or replace function portal.crm_stage_category(stage text) returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when stage in ('to_contact', 'contacted', 'meeting_scheduled') then 'lead'
    when stage in ('in_conversation', 'proposal_sent', 'rfp_applied') then 'opportunity'
    when stage = 'won' then 'client'
    when stage = 'nurture' then 'later'
    else 'closed' end;
$$;

-- The board. Lost and RFP expired cards stay for lost_keep_days, then drop off.
create or replace function portal.crm_board(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'dealId', d.id, 'organizationId', o.id, 'organizationName', o.name,
    'stage', d.stage, 'contactName', c.name, 'source', o.source,
    'followUpOn', d.follow_up_on, 'nextStep', d.next_step, 'lifecycle', o.lifecycle,
    'contactEmail', c.email, 'proposalSentAt', d.proposal_sent_at,
    'valueEstimate', d.value_estimate, 'lostReason', d.lost_reason,
    'isRfp', portal.tags_have_rfp(o.tags))
    order by d.created_at), '[]'::jsonb)
  from portal.crm_deals d
  join portal.organizations o on o.id = d.organization_id
  left join lateral (
    select x.name, x.email from portal.crm_contacts x where x.organization_id = o.id
    order by x.is_main desc, x.created_at limit 1
  ) c on true
  where o.archived_at is null
    and (d.stage not in ('lost', 'rfp_expired')
         or d.lost_at >= portal.p_now(p) - make_interval(days => (select s.lost_keep_days from portal.automation_settings s)));
$$;

-- Move a deal. Lost needs a reason. An RFP contact uses RFP applied, RFP expired, Won and Lost; others never use the RFP stages.
create or replace function portal.crm_move_stage(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.crm_deals;
  new_stage text := p ->> 'stage';
  reason text := nullif(left(trim(coalesce(p ->> 'lostReason', '')), 500), '');
  rfp boolean;
begin
  perform portal.require_owner(admin_id);
  select * into d from portal.crm_deals where id = (p ->> 'dealId')::uuid for update;
  if not found then
    raise exception 'portal:not_found';
  end if;
  if new_stage is null or new_stage not in
     ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent',
      'won', 'nurture', 'lost', 'rfp_applied', 'rfp_expired') then
    raise exception 'portal:invalid_input';
  end if;
  select portal.tags_have_rfp(o.tags) into rfp from portal.organizations o where o.id = d.organization_id;
  if new_stage in ('rfp_applied', 'rfp_expired') and not coalesce(rfp, false) then
    raise exception 'portal:invalid_input';
  end if;
  if coalesce(rfp, false) and new_stage not in ('rfp_applied', 'rfp_expired', 'won', 'lost') then
    raise exception 'portal:invalid_input';
  end if;
  if new_stage = 'lost' and reason is null then
    raise exception 'portal:invalid_input';
  end if;
  if new_stage = d.stage and (new_stage <> 'lost' or reason is not distinct from d.lost_reason) then
    return jsonb_build_object('stage', d.stage);
  end if;

  update portal.crm_deals set
    stage = new_stage,
    won_at = case when new_stage = 'won' then portal.p_now(p) else null end,
    lost_at = case when new_stage in ('lost', 'rfp_expired') then coalesce(d.lost_at, portal.p_now(p)) else null end,
    lost_reason = case when new_stage = 'lost' then reason else null end
  where id = d.id;
  if new_stage <> d.stage then
    insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by)
    values (d.id, d.stage, new_stage, admin_id);
  end if;
  insert into portal.crm_timeline (organization_id, kind, title, body, actor_admin_id)
  values (d.organization_id, 'stage_change',
          'Stage: ' || portal.crm_stage_label(d.stage) || ' to ' || portal.crm_stage_label(new_stage),
          case when new_stage = 'lost' then 'Reason: ' || reason end, admin_id);
  perform portal.log_activity(d.organization_id, admin_id, 'deal_stage_changed', 'deal', d.id,
    jsonb_build_object('from', d.stage, 'to', new_stage));
  return jsonb_build_object('stage', new_stage);
end;
$$;

-- Turn the RFP label on or off for a contact (owner only). On: open deals go to RFP applied.
-- Off: deals in an RFP stage go back to New. Won and Lost deals stay as they are.
create function portal.crm_set_rfp(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org_id uuid := (p ->> 'organizationId')::uuid;
  want boolean := coalesce((p ->> 'value')::boolean, false);
  org portal.organizations;
  d portal.crm_deals;
  to_stage text;
begin
  perform portal.require_owner(admin_id);
  select * into org from portal.organizations where id = org_id for update;
  if not found then
    raise exception 'portal:not_found';
  end if;
  if want = portal.tags_have_rfp(org.tags) then
    return jsonb_build_object('isRfp', want);
  end if;
  update portal.organizations set tags = case
      when want then array_append(coalesce(tags, '{}'), 'RFP')
      else array(select t from unnest(coalesce(tags, '{}')) t where lower(trim(t)) <> 'rfp') end
   where id = org_id;
  for d in
    select * from portal.crm_deals
     where organization_id = org_id
       and ((want and stage not in ('won', 'lost', 'rfp_applied', 'rfp_expired'))
         or (not want and stage in ('rfp_applied', 'rfp_expired')))
     for update
  loop
    to_stage := case when want then 'rfp_applied' else 'to_contact' end;
    update portal.crm_deals set stage = to_stage, lost_at = null, won_at = null, lost_reason = null where id = d.id;
    insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by)
    values (d.id, d.stage, to_stage, admin_id);
    insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
    values (org_id, 'stage_change',
            'Stage: ' || portal.crm_stage_label(d.stage) || ' to ' || portal.crm_stage_label(to_stage), admin_id);
  end loop;
  perform portal.log_activity(org_id, admin_id, case when want then 'rfp_label_on' else 'rfp_label_off' end, 'organization', org_id);
  return jsonb_build_object('isRfp', want);
end;
$$;

-- How long Lost cards stay on the board (owner only).
create function portal.admin_set_lost_keep_days(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  n integer;
begin
  perform portal.require_owner(admin_id);
  if coalesce(p ->> 'days', '') !~ '^[0-9]{1,3}$' then
    raise exception 'portal:invalid_input';
  end if;
  n := (p ->> 'days')::integer;
  if n < 1 or n > 365 then
    raise exception 'portal:invalid_input';
  end if;
  update portal.automation_settings set lost_keep_days = n, updated_at = portal.p_now(p);
  perform portal.log_activity(null, admin_id, 'lost_keep_days_changed', 'automation', null, jsonb_build_object('days', n));
  return portal.admin_automations(p);
end;
$$;
create or replace function portal.admin_automations(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object(
    'paused', (select paused from portal.automation_settings),
    'lostKeepDays', (select lost_keep_days from portal.automation_settings),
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
