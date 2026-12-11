-- Deliverable rounds (Phase 5b). DRAFT until the owner approves; do not apply before then.
-- A round is one version of a deliverable that the owner posts for the client to review: a file already
-- uploaded to Files (From Saige), or, for the final delivery only, an https link. Each deliverable has
-- the project's included rounds (default 2); later rounds are labelled "Extra round". Posting a round
-- hands the deliverable to the client (status in_review). Decisions (approve, request changes, which
-- freeze a round and hand the deliverable back) come with 0050; here nothing freezes or hands back yet.
-- Adds two tables, two unique keys and three functions; replaces six functions. No existing row changes.
--  - A round's file cannot be removed from Files while a round uses it.
--  - A deliverable with a posted round cannot be removed, and its final-delivery flag cannot change.
--  - A client's first look at a round is recorded once per person and written to the activity log (R12).

alter table portal.documents add constraint documents_id_org_key unique (id, organization_id);
alter table portal.deliverables add constraint deliverables_id_org_key unique (id, organization_id);

create table portal.deliverable_rounds (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  deliverable_id uuid not null,
  round_no integer not null check (round_no > 0),
  document_id uuid,
  link_url text check (link_url is null or (length(link_url) <= 500 and link_url ~ '^https://')),
  note text not null default '' check (length(note) <= 2000),
  -- review period: the deliverable's review_days in business days from the day it was posted (US Eastern)
  due_on date not null,
  -- true when round_no is beyond the project's included rounds
  extra_round boolean not null default false,
  posted_by_admin uuid not null references portal.admins (id),
  posted_at timestamptz not null default now(),
  -- set when a decision closes the round (0050); a frozen round never changes again
  frozen_at timestamptz,
  constraint rounds_deliverable_fk foreign key (deliverable_id, organization_id) references portal.deliverables (id, organization_id),
  constraint rounds_document_fk foreign key (document_id, organization_id) references portal.documents (id, organization_id),
  constraint rounds_one_source check (num_nonnulls(document_id, link_url) = 1),
  constraint rounds_order_key unique (deliverable_id, round_no)
);
create index rounds_org_idx on portal.deliverable_rounds (organization_id, deliverable_id);
create index rounds_document_idx on portal.deliverable_rounds (document_id) where document_id is not null;
alter table portal.deliverable_rounds enable row level security;

-- Rounds are never deleted, and the only change ever allowed is stamping frozen_at once.
create function portal.rounds_freeze_only() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then raise exception 'portal:append_only'; end if;
  if old.frozen_at is not null
     or (to_jsonb(new) - 'frozen_at') is distinct from (to_jsonb(old) - 'frozen_at') then
    raise exception 'portal:append_only';
  end if;
  return new;
end;
$$;
create trigger rounds_freeze_only before update or delete on portal.deliverable_rounds
  for each row execute function portal.rounds_freeze_only();

-- Who looked at which round first. One row per person and round.
create table portal.round_views (
  round_id uuid not null references portal.deliverable_rounds (id),
  person_id uuid not null references portal.people (id),
  organization_id uuid not null references portal.organizations (id),
  first_viewed_at timestamptz not null default now(),
  primary key (round_id, person_id)
);
alter table portal.round_views enable row level security;
create trigger round_views_append_only before update or delete on portal.round_views
  for each row execute function portal.refuse_change();

-- ------------------------------------------------------------------ helpers

-- The rounds of one deliverable, oldest first, as the screens need them.
create function portal.rounds_of(deliverable uuid) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id, 'roundNo', r.round_no, 'extra', r.extra_round, 'dueOn', r.due_on, 'postedAt', r.posted_at,
      'note', r.note, 'linkUrl', r.link_url, 'frozen', r.frozen_at is not null,
      'document', case when d.id is null then null else jsonb_build_object(
        'id', d.id, 'name', d.display_name, 'size', d.size_bytes,
        'available', d.status = 'ready' and d.expired_at is null) end,
      'firstViewedAt', (select min(v.first_viewed_at) from portal.round_views v where v.round_id = r.id)
    ) order by r.round_no), '[]'::jsonb)
    from portal.deliverable_rounds r
    left join portal.documents d on d.id = r.document_id
   where r.deliverable_id = deliverable;
$$;

-- Same as before, plus the rounds and how many rounds the project includes.
create or replace function portal.deliverable_json(d portal.deliverables, locked boolean) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', d.id, 'kind', d.kind, 'title', d.title, 'sortOrder', d.sort_order, 'isFinal', d.is_final,
    'reviewDays', d.review_days, 'approvedAt', d.approved_at,
    'state', case when d.status = 'approved' then 'approved' when locked then 'locked' else d.status end,
    'includedRounds', (select pr.included_rounds from portal.projects pr where pr.id = d.project_id),
    'rounds', portal.rounds_of(d.id));
$$;

-- ----------------------------------------------------------------- owner side

-- Post a round: a file already in Files (From Saige, ready) or, for the final delivery only, a link.
create function portal.admin_post_round(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.deliverables;
  pr portal.projects;
  doc_id uuid := nullif(p ->> 'documentId', '')::uuid;
  link text := nullif(btrim(coalesce(p ->> 'linkUrl', '')), '');
  doc portal.documents;
  n integer;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into d from portal.deliverables where id = (p ->> 'deliverableId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  select * into pr from portal.projects where id = d.project_id;
  if pr.phase <> 'project' then perform portal.err('wrong_phase'); end if;
  if d.status = 'approved' then perform portal.err('already_approved'); end if;
  if d.status = 'in_review' then perform portal.err('not_your_turn'); end if;
  if exists (select 1 from portal.deliverables x where x.project_id = d.project_id and x.sort_order < d.sort_order and x.status <> 'approved') then
    perform portal.err('deliverable_locked');
  end if;
  if num_nonnulls(doc_id, link) <> 1 then perform portal.err('invalid_input'); end if;
  if link is not null then
    if not d.is_final then perform portal.err('link_not_allowed'); end if;
    if link !~ '^https://' or length(link) > 500 then perform portal.err('invalid_input'); end if;
  else
    select * into doc from portal.documents
     where id = doc_id and organization_id = d.organization_id and folder = 'from_owner' and status = 'ready' and expired_at is null;
    if not found then perform portal.err('not_found'); end if;
  end if;
  n := coalesce((select max(r.round_no) from portal.deliverable_rounds r where r.deliverable_id = d.id), 0) + 1;
  insert into portal.deliverable_rounds (organization_id, deliverable_id, round_no, document_id, link_url, note, due_on, extra_round, posted_by_admin, posted_at)
  values (d.organization_id, d.id, n, doc_id, link, coalesce(btrim(p ->> 'note'), ''),
          portal.add_business_days((portal.p_now(p) at time zone 'America/New_York')::date, d.review_days),
          n > pr.included_rounds, admin_id, portal.p_now(p));
  update portal.deliverables set status = 'in_review', updated_at = portal.p_now(p) where id = d.id;
  perform portal.log_activity(d.organization_id, admin_id, 'round_posted', 'deliverable', d.id,
    jsonb_build_object('title', d.title, 'round', n, 'extra', n > pr.included_rounds, 'link', link is not null));
  return portal.deliverables_of(d.project_id);
end;
$$;

-- The owner may not remove a deliverable that has a round. (Replaces the 0048 version.)
create or replace function portal.admin_remove_deliverable(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.deliverables;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into d from portal.deliverables where id = (p ->> 'deliverableId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if d.kind = 'design_document' or d.status <> 'waiting_owner' then perform portal.err('invalid_input'); end if;
  if exists (select 1 from portal.deliverable_rounds r where r.deliverable_id = d.id) then perform portal.err('has_rounds'); end if;
  delete from portal.deliverables where id = d.id;
  perform portal.log_activity(d.organization_id, admin_id, 'deliverable_removed', 'deliverable', d.id,
    jsonb_build_object('title', d.title));
  return portal.deliverables_of(d.project_id);
end;
$$;

-- The final-delivery flag cannot change once a round exists (a link round needs it). (Replaces the 0048 version.)
create or replace function portal.admin_update_deliverable(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.deliverables;
  new_final boolean;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into d from portal.deliverables where id = (p ->> 'deliverableId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if d.status = 'approved' then perform portal.err('already_approved'); end if;
  new_final := case when p ? 'isFinal' then (p ->> 'isFinal')::boolean else d.is_final end;
  if new_final and d.kind = 'design_document' then perform portal.err('invalid_input'); end if;
  if new_final is distinct from d.is_final
     and exists (select 1 from portal.deliverable_rounds r where r.deliverable_id = d.id) then
    perform portal.err('has_rounds');
  end if;
  if new_final and not d.is_final
     and exists (select 1 from portal.deliverables x where x.project_id = d.project_id and x.is_final) then
    perform portal.err('final_exists');
  end if;
  update portal.deliverables
     set title = case when p ? 'title' then btrim(p ->> 'title') else title end,
         review_days = case when p ? 'reviewDays' then (p ->> 'reviewDays')::integer else review_days end,
         is_final = new_final,
         updated_at = portal.p_now(p)
   where id = d.id
   returning * into d;
  perform portal.log_activity(d.organization_id, admin_id, 'deliverable_updated', 'deliverable', d.id,
    jsonb_build_object('title', d.title, 'final', d.is_final, 'reviewDays', d.review_days));
  return portal.deliverables_of(d.project_id);
end;
$$;

-- A file that a round uses cannot be removed from Files. (Replaces the 0033 version.)
create or replace function portal.admin_remove_document(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.documents;
begin
  if not exists (select 1 from portal.admins where id = admin_id and active) then perform portal.err('forbidden'); end if;
  if exists (select 1 from portal.deliverable_rounds r where r.document_id = (p ->> 'documentId')::uuid) then
    perform portal.err('file_in_use');
  end if;
  update portal.documents set status = 'removed' where id = (p ->> 'documentId')::uuid and status = 'ready' returning * into d;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(d.organization_id, admin_id, 'file_removed', 'document', d.id, jsonb_build_object('folder', d.folder));
  return jsonb_build_object('ok', true, 'r2Key', d.r2_key);
end;
$$;

-- ---------------------------------------------------------------- client side

-- A person of the organization opened a round. Recorded once per person; later calls change nothing.
create function portal.client_mark_round_viewed(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  r portal.deliverable_rounds;
  added integer;
begin
  select x.* into r
    from portal.deliverable_rounds x
    join portal.people pe on pe.organization_id = x.organization_id
   where x.id = (p ->> 'roundId')::uuid and pe.id = person and pe.active;
  if not found then perform portal.err('not_found'); end if;
  insert into portal.round_views (round_id, person_id, organization_id, first_viewed_at)
  values (r.id, person, r.organization_id, portal.p_now(p))
  on conflict do nothing;
  get diagnostics added = row_count;
  if added > 0 then
    insert into portal.activity_log (organization_id, actor_person_id, event, target_type, target_id, details)
    values (r.organization_id, person, 'round_viewed', 'deliverable', r.deliverable_id, jsonb_build_object('round', r.round_no));
  end if;
  return jsonb_build_object('ok', true);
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
