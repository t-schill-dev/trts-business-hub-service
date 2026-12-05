-- Contacts import from a CSV file (0061). Approved by the owner and applied on UAT on 5 December 2026. Apply after 0060.
-- Plan: docs/phases/import-contacts-and-motion-plan-2026-12-05.md in the web repo.
--  - The browser reads the CSV and maps its columns; this function gets the mapped rows and checks every row
--    again here. dryRun = true writes nothing and returns what would happen, row by row.
--  - Rows with the same organization name become one organization with several people.
--  - An organization becomes a deal on the Pipeline only when its row has a stage. With no stage it stays in
--    Contacts only, so a big import never fills the board.
--  - Email is optional (people reached through a contact form have none).
--  - Already in the database (same email or same organization name): the row is skipped, nothing is
--    overwritten. Same work domain only: added, and flagged as a possible duplicate (the existing flag).
--  - No automation fires for imported deals: portal.importing is on for the length of the call.
--  - Every import is a batch. Undo, within 7 days, removes the organizations nobody has touched since; the
--    touched ones stay and are listed.
-- Adds one table and one column, a timeline kind 'imported', and four functions. Replaces trg_auto_stage.

create table portal.import_batches (
  id uuid primary key default gen_random_uuid(),
  file_name text not null check (length(file_name) between 1 and 200),
  created_by uuid not null references portal.admins (id),
  created_at timestamptz not null default now(),
  rows_total integer not null check (rows_total >= 0),
  organizations_added integer not null default 0,
  contacts_added integer not null default 0,
  deals_added integer not null default 0,
  rows_skipped integer not null default 0,
  undone_at timestamptz,
  undone_by uuid references portal.admins (id),
  organizations_removed integer
);
alter table portal.import_batches enable row level security;

alter table portal.organizations add column import_batch_id uuid references portal.import_batches (id);
create index organizations_import_batch_idx on portal.organizations (import_batch_id) where import_batch_id is not null;

alter table portal.crm_timeline drop constraint crm_timeline_kind_check;
alter table portal.crm_timeline add constraint crm_timeline_kind_check
  check (kind in ('note', 'call', 'email', 'lead_created', 'stage_change', 'invited', 'booking', 'imported'));

-- Same as 0059, but silent while an import runs.
create or replace function portal.trg_auto_stage() returns trigger
language plpgsql
set search_path = ''
as $$
declare org uuid;
begin
  if coalesce(current_setting('portal.importing', true), '') = 'on' then
    return new;
  end if;
  select organization_id into org from portal.crm_deals where id = new.deal_id;
  if org is not null and new.to_stage in ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent', 'won', 'nurture', 'lost') then
    perform portal.emit_automation_event('lead_stage', org, new.id::text, jsonb_build_object('stage', new.to_stage), new.created_at);
  end if;
  return new;
end;
$$;

-- One row's problems, in plain codes the screen turns into words. Empty array = the row is fine.
create function portal.import_row_problems(r jsonb) returns text[]
language plpgsql
immutable
set search_path = ''
as $$
declare
  probs text[] := '{}';
  t text;
  d text;
begin
  if coalesce(trim(r ->> 'organization'), '') = '' and coalesce(trim(r ->> 'contactName'), '') = '' then
    probs := array_append(probs, 'no_name');
  end if;
  if length(trim(coalesce(r ->> 'organization', ''))) > 200 or length(trim(coalesce(r ->> 'contactName', ''))) > 200
     or length(trim(coalesce(r ->> 'title', ''))) > 200 or length(trim(coalesce(r ->> 'phone', ''))) > 60
     or length(trim(coalesce(r ->> 'source', ''))) > 60 or length(trim(coalesce(r ->> 'need', ''))) > 1000
     or length(trim(coalesce(r ->> 'nextStep', ''))) > 300 or length(coalesce(r ->> 'note', '')) > 5000
     or length(trim(coalesce(r ->> 'email', ''))) > 320 then
    probs := array_append(probs, 'too_long');
  end if;
  if jsonb_typeof(r -> 'tags') = 'array' then
    if jsonb_array_length(r -> 'tags') > 10 then probs := array_append(probs, 'too_many_tags'); end if;
    for t in select jsonb_array_elements_text(r -> 'tags') loop
      if length(trim(t)) > 40 then probs := array_append(probs, 'too_long'); exit; end if;
    end loop;
  end if;
  t := trim(coalesce(r ->> 'email', ''));
  if t <> '' and t !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    probs := array_append(probs, 'bad_email');
  end if;
  foreach d in array array[r ->> 'followUpOn', r ->> 'lastContacted'] loop
    d := trim(coalesce(d, ''));
    if d <> '' then
      if d !~ '^\d{4}-\d{2}-\d{2}$' then
        probs := array_append(probs, 'bad_date');
      else
        begin
          perform d::date;
        exception when others then
          probs := array_append(probs, 'bad_date');
        end;
      end if;
    end if;
  end loop;
  t := trim(coalesce(r ->> 'stage', ''));
  if t <> '' and t not in ('to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent',
                           'won', 'nurture', 'lost', 'past_client') then
    probs := array_append(probs, 'bad_stage');
  end if;
  t := trim(coalesce(r ->> 'valueEstimate', ''));
  if t <> '' and (t !~ '^\d{1,10}(\.\d{1,2})?$') then
    probs := array_append(probs, 'bad_number');
  end if;
  t := trim(coalesce(r ->> 'origin', ''));
  if t <> '' and t not in ('inbound', 'outbound') then
    probs := array_append(probs, 'bad_origin');
  end if;
  return array(select distinct x from unnest(probs) x order by x);
end;
$$;

-- p: adminId, fileName, dryRun, rows (array of mapped rows, each with "line", the row number in the file).
-- Returns { batchId, summary, rows: [{ line, status: add | duplicate | problem, problems, warnings, match }] }.
create function portal.crm_import_contacts(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  dry boolean := coalesce((p ->> 'dryRun')::boolean, true);
  file_name text := left(coalesce(nullif(trim(p ->> 'fileName'), ''), 'import.csv'), 200);
  rows_in jsonb := coalesce(p -> 'rows', '[]'::jsonb);
  batch_id uuid;
  g record;
  r record;
  dupes jsonb;
  hard jsonb;
  soft jsonb;
  org_id uuid;
  deal_id uuid;
  lead_row jsonb;
  v_stage text;
  v_lifecycle text;
  v_note text;
  first_contact boolean;
  seen_emails text[];
  result_rows jsonb := '[]'::jsonb;
  n_org integer := 0;
  n_org_dry integer := 0;
  n_contacts integer := 0;
  n_deals integer := 0;
  n_skipped integer := 0;
  n_add integer := 0;
  n_dup integer := 0;
  n_prob integer := 0;
begin
  perform portal.require_owner(admin_id);
  if jsonb_typeof(rows_in) <> 'array' or jsonb_array_length(rows_in) = 0 then perform portal.err('invalid_input'); end if;
  if jsonb_array_length(rows_in) > 2000 then perform portal.err('too_many_rows'); end if;

  create temp table if not exists import_work (
    idx integer, line integer, r jsonb, problems text[], grp text, warnings text[]
  ) on commit drop;
  truncate import_work;
  insert into import_work (idx, line, r, problems, grp, warnings)
  select x.ord::integer, coalesce((x.v ->> 'line')::integer, x.ord::integer + 1), x.v,
         portal.import_row_problems(x.v),
         portal.norm_org_name(coalesce(nullif(trim(x.v ->> 'organization'), ''), trim(x.v ->> 'contactName'))),
         '{}'
    from jsonb_array_elements(rows_in) with ordinality as x(v, ord);

  -- Rows with problems are reported and left out; the rest are grouped by organization.
  for r in select * from import_work where cardinality(problems) > 0 order by idx loop
    n_prob := n_prob + 1;
    n_skipped := n_skipped + 1;
    result_rows := result_rows || jsonb_build_object('line', r.line, 'status', 'problem', 'problems', to_jsonb(r.problems),
                                                     'warnings', '[]'::jsonb, 'match', null);
  end loop;

  if not dry then
    insert into portal.import_batches (file_name, created_by, rows_total)
    values (file_name, admin_id, jsonb_array_length(rows_in)) returning id into batch_id;
    perform set_config('portal.importing', 'on', true);
  end if;

  for g in
    select grp, min(idx) as first_idx from import_work where cardinality(problems) = 0 group by grp order by min(idx)
  loop
    dupes := portal.crm_find_duplicates(jsonb_build_object(
      'emails', coalesce((select jsonb_agg(lower(trim(w.r ->> 'email'))) from import_work w
                           where w.grp = g.grp and cardinality(w.problems) = 0 and trim(coalesce(w.r ->> 'email', '')) <> ''), '[]'::jsonb),
      'name', (select coalesce(nullif(trim(w.r ->> 'organization'), ''), trim(w.r ->> 'contactName')) from import_work w where w.idx = g.first_idx)));
    hard := coalesce((select jsonb_agg(d) from jsonb_array_elements(dupes) d
                       where d -> 'reasons' ? 'same_email' or d -> 'reasons' ? 'same_name'), '[]'::jsonb);
    soft := coalesce((select jsonb_agg(d) from jsonb_array_elements(dupes) d
                       where not (d -> 'reasons' ? 'same_email' or d -> 'reasons' ? 'same_name')), '[]'::jsonb);

    if jsonb_array_length(hard) > 0 then
      for r in select * from import_work where grp = g.grp and cardinality(problems) = 0 order by idx loop
        n_dup := n_dup + 1;
        n_skipped := n_skipped + 1;
        result_rows := result_rows || jsonb_build_object('line', r.line, 'status', 'duplicate', 'problems', '[]'::jsonb,
          'warnings', '[]'::jsonb,
          'match', jsonb_build_object('organizationId', hard -> 0 ->> 'organizationId', 'name', hard -> 0 ->> 'name',
                                      'reasons', hard -> 0 -> 'reasons'));
      end loop;
      continue;
    end if;

    -- The deal comes from the first row of the group that has a stage.
    select w.r into lead_row from import_work w
     where w.grp = g.grp and cardinality(w.problems) = 0 and trim(coalesce(w.r ->> 'stage', '')) <> ''
     order by w.idx limit 1;
    v_stage := nullif(trim(coalesce(lead_row ->> 'stage', '')), '');
    v_lifecycle := case when v_stage = 'past_client' then 'past_client' else 'lead' end;

    update import_work w set warnings = array_append(w.warnings, 'stage_from_first_row')
     where w.grp = g.grp and cardinality(w.problems) = 0 and lead_row is not null and w.r is distinct from lead_row
       and trim(coalesce(w.r ->> 'stage', '')) <> '' and trim(w.r ->> 'stage') <> v_stage;
    update import_work w set warnings = array_append(w.warnings, 'no_stage_no_deal')
     where w.grp = g.grp and cardinality(w.problems) = 0 and (v_stage is null or v_stage = 'past_client')
       and (trim(coalesce(w.r ->> 'need', '')) <> '' or trim(coalesce(w.r ->> 'nextStep', '')) <> ''
            or trim(coalesce(w.r ->> 'followUpOn', '')) <> '' or trim(coalesce(w.r ->> 'valueEstimate', '')) <> '');
    if jsonb_array_length(soft) > 0 then
      update import_work w set warnings = array_append(w.warnings, 'possible_duplicate')
       where w.grp = g.grp and cardinality(w.problems) = 0;
    end if;
    -- The same email twice in one organization: one person.
    update import_work w set warnings = array_append(w.warnings, 'same_person_twice')
     where w.grp = g.grp and cardinality(w.problems) = 0 and trim(coalesce(w.r ->> 'email', '')) <> ''
       and exists (select 1 from import_work v where v.grp = g.grp and cardinality(v.problems) = 0 and v.idx < w.idx
                      and lower(trim(v.r ->> 'email')) = lower(trim(w.r ->> 'email')));

    if not dry then
      insert into portal.organizations (name, lifecycle, source, tags, origin, do_not_contact, possible_duplicate_of, import_batch_id)
      select
        (select coalesce(nullif(trim(w.r ->> 'organization'), ''), trim(w.r ->> 'contactName')) from import_work w where w.idx = g.first_idx),
        v_lifecycle,
        coalesce((select nullif(trim(w.r ->> 'source'), '') from import_work w
                   where w.grp = g.grp and cardinality(w.problems) = 0 and trim(coalesce(w.r ->> 'source', '')) <> '' order by w.idx limit 1),
                 left('Import: ' || file_name, 60)),
        coalesce(array(select distinct trim(t) from import_work w, jsonb_array_elements_text(
                         case when jsonb_typeof(w.r -> 'tags') = 'array' then w.r -> 'tags' else '[]'::jsonb end) t
                        where w.grp = g.grp and cardinality(w.problems) = 0 and trim(t) <> '' order by 1 limit 10), '{}'),
        (select nullif(trim(w.r ->> 'origin'), '') from import_work w
          where w.grp = g.grp and cardinality(w.problems) = 0 and trim(coalesce(w.r ->> 'origin', '')) <> '' order by w.idx limit 1),
        exists (select 1 from import_work w where w.grp = g.grp and cardinality(w.problems) = 0
                  and lower(coalesce(w.r ->> 'doNotContact', '')) in ('true', 'yes', 'y', '1')),
        (soft -> 0 ->> 'organizationId')::uuid,
        batch_id
      returning id into org_id;
      n_org := n_org + 1;

      first_contact := true;
      seen_emails := '{}';
      for r in select * from import_work where grp = g.grp and cardinality(problems) = 0 order by idx loop
        if trim(coalesce(r.r ->> 'contactName', '')) <> '' and not ('same_person_twice' = any(r.warnings)) then
          insert into portal.crm_contacts (organization_id, name, email, title, phone, is_main)
          values (org_id, trim(r.r ->> 'contactName'), nullif(lower(trim(coalesce(r.r ->> 'email', ''))), ''),
                  nullif(trim(coalesce(r.r ->> 'title', '')), ''), nullif(trim(coalesce(r.r ->> 'phone', '')), ''), first_contact);
          first_contact := false;
          n_contacts := n_contacts + 1;
        end if;
      end loop;

      if v_stage is not null and v_stage <> 'past_client' then
        insert into portal.crm_deals (organization_id, title, need, stage, value_estimate, next_step, follow_up_on,
                                      won_at, lost_at, lost_reason)
        values (org_id,
                (select coalesce(nullif(trim(w.r ->> 'organization'), ''), trim(w.r ->> 'contactName')) from import_work w where w.idx = g.first_idx),
                nullif(trim(coalesce(lead_row ->> 'need', '')), ''), v_stage,
                nullif(trim(coalesce(lead_row ->> 'valueEstimate', '')), '')::numeric,
                nullif(trim(coalesce(lead_row ->> 'nextStep', '')), ''),
                nullif(trim(coalesce(lead_row ->> 'followUpOn', '')), '')::date,
                case when v_stage = 'won' then now() end,
                case when v_stage = 'lost' then now() end,
                case when v_stage = 'lost' then 'Closed before the import' end)
        returning id into deal_id;
        insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by)
        values (deal_id, null, v_stage, admin_id);
        n_deals := n_deals + 1;
      end if;

      -- One timeline entry per organization: where it came from, plus the notes and last-contacted dates.
      select string_agg(x, E'\n' order by i) into v_note from (
        select w.idx as i, concat_ws(E'\n',
                 nullif(trim(coalesce(w.r ->> 'note', '')), ''),
                 case when trim(coalesce(w.r ->> 'lastContacted', '')) <> '' then 'Last contacted: ' || trim(w.r ->> 'lastContacted') end) as x
          from import_work w where w.grp = g.grp and cardinality(w.problems) = 0) s
       where x <> '';
      insert into portal.crm_timeline (organization_id, kind, title, body, actor_admin_id)
      values (org_id, 'imported', 'Imported from ' || file_name, coalesce(v_note, ''), admin_id);
    end if;

    n_org_dry := n_org_dry + 1;
    for r in select * from import_work where grp = g.grp and cardinality(problems) = 0 order by idx loop
      n_add := n_add + 1;
      result_rows := result_rows || jsonb_build_object('line', r.line, 'status', 'add', 'problems', '[]'::jsonb,
        'warnings', to_jsonb(array(select distinct x from unnest(r.warnings) x order by x)),
        'match', case when jsonb_array_length(soft) > 0 then jsonb_build_object(
                   'organizationId', soft -> 0 ->> 'organizationId', 'name', soft -> 0 ->> 'name', 'reasons', soft -> 0 -> 'reasons') end);
    end loop;
  end loop;

  if not dry then
    perform set_config('portal.importing', 'off', true);
    update portal.import_batches
       set organizations_added = n_org, contacts_added = n_contacts, deals_added = n_deals, rows_skipped = n_skipped
     where id = batch_id;
    insert into portal.activity_log (actor_admin_id, event, target_type, target_id, details)
    values (admin_id, 'contacts_imported', 'import_batch', batch_id,
            jsonb_build_object('fileName', file_name, 'organizations', n_org, 'contacts', n_contacts, 'deals', n_deals, 'skipped', n_skipped));
  end if;

  return jsonb_build_object(
    'batchId', batch_id,
    'dryRun', dry,
    'summary', jsonb_build_object('rows', jsonb_array_length(rows_in), 'add', n_add, 'duplicate', n_dup, 'problem', n_prob,
                                  'organizations', case when dry then n_org_dry else n_org end,
                                  'contacts', n_contacts, 'deals', n_deals),
    'rows', coalesce((select jsonb_agg(x order by (x ->> 'line')::integer) from jsonb_array_elements(result_rows) x), '[]'::jsonb));
end;
$$;

-- Imports, newest first, with whether Undo is still possible (7 days, not undone yet).
create function portal.crm_list_imports(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'fileName', b.file_name, 'createdAt', b.created_at, 'rowsTotal', b.rows_total,
      'organizationsAdded', b.organizations_added, 'contactsAdded', b.contacts_added, 'dealsAdded', b.deals_added,
      'rowsSkipped', b.rows_skipped, 'undoneAt', b.undone_at, 'organizationsRemoved', b.organizations_removed,
      'canUndo', b.undone_at is null and portal.p_now(p) < b.created_at + interval '7 days')
    order by b.created_at desc), '[]'::jsonb)
  from portal.import_batches b;
$$;

-- An imported organization nobody has touched since the import.
create function portal.import_untouched(org portal.organizations) returns boolean
language sql
stable
set search_path = ''
as $$
  select org.updated_at <= org.created_at + interval '1 second'
     and org.lifecycle in ('lead', 'past_client')
     and not exists (select 1 from portal.crm_timeline t where t.organization_id = org.id and t.kind <> 'imported')
     and not exists (select 1 from portal.activity_log a where a.organization_id = org.id)
     and not exists (select 1 from portal.people x where x.organization_id = org.id)
     and not exists (select 1 from portal.projects x where x.organization_id = org.id)
     and not exists (select 1 from portal.crm_tasks x where x.organization_id = org.id)
     and not exists (select 1 from portal.crm_bookings x where x.organization_id = org.id)
     and not exists (select 1 from portal.team_messages x where x.organization_id = org.id)
     and not exists (select 1 from portal.automation_events x where x.organization_id = org.id)
     and not exists (select 1 from portal.organizations x where x.possible_duplicate_of = org.id)
     and not exists (select 1 from portal.crm_contacts c where c.organization_id = org.id
                       and c.updated_at > c.created_at + interval '1 second')
     and not exists (select 1 from portal.crm_deals d where d.organization_id = org.id
                       and (d.updated_at > d.created_at + interval '1 second'
                            or (select count(*) from portal.crm_deal_stage_history h where h.deal_id = d.id) > 1));
$$;

-- Undo: removes the batch's untouched organizations (and their people, deal, history and import note).
-- Returns what was removed and what was kept because someone worked on it.
create function portal.crm_undo_import(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  b portal.import_batches;
  removed uuid[];
  kept jsonb;
begin
  perform portal.require_owner(admin_id);
  select * into b from portal.import_batches where id = (p ->> 'batchId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if b.undone_at is not null then perform portal.err('already_undone'); end if;
  if portal.p_now(p) >= b.created_at + interval '7 days' then perform portal.err('undo_expired'); end if;

  removed := array(select o.id from portal.organizations o where o.import_batch_id = b.id and portal.import_untouched(o));
  kept := coalesce((select jsonb_agg(jsonb_build_object('organizationId', o.id, 'name', o.name) order by o.name)
                      from portal.organizations o where o.import_batch_id = b.id and not (o.id = any(removed))), '[]'::jsonb);

  perform set_config('portal.allow_purge', 'on', true);
  delete from portal.crm_deal_stage_history where deal_id in (select id from portal.crm_deals where organization_id = any(removed));
  delete from portal.crm_deals where organization_id = any(removed);
  delete from portal.crm_timeline where organization_id = any(removed);
  delete from portal.crm_contacts where organization_id = any(removed);
  delete from portal.organizations where id = any(removed);
  perform set_config('portal.allow_purge', 'off', true);

  update portal.import_batches
     set undone_at = portal.p_now(p), undone_by = admin_id, organizations_removed = cardinality(removed)
   where id = b.id;
  insert into portal.activity_log (actor_admin_id, event, target_type, target_id, details)
  values (admin_id, 'import_undone', 'import_batch', b.id,
          jsonb_build_object('fileName', b.file_name, 'removed', cardinality(removed), 'kept', jsonb_array_length(kept)));
  return jsonb_build_object('removed', cardinality(removed), 'kept', kept);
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
