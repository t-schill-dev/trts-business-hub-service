-- Decisions and round comments (Phase 5c). DRAFT until the owner approves; do not apply before then.
-- The project's named approver decides each round: Approve (the deliverable is approved and the next one
-- opens) or Request changes (a comment is required; the round closes and the deliverable goes back to the
-- owner, who posts the next round). Everyone on the client team, and the owner, can comment on the open round.
-- Adds two tables and one unique key; replaces three functions; adds four. No existing row changes.
--  - One decision per round, never changed or deleted. Closing a round stamps frozen_at (0049 allows that once).
--  - Round comments are never edited or deleted. Only the open (not closed) round takes comments.
--  - Only the approver named on the project can decide (not_approver), the rest of the team cannot.
--  - The project conversation (Messages) is not here; it follows in its own migration.

alter table portal.deliverable_rounds add constraint rounds_id_org_key unique (id, organization_id);

create table portal.round_comments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  round_id uuid not null,
  author_person_id uuid references portal.people (id),
  author_admin_id uuid references portal.admins (id),
  body text not null check (length(body) between 1 and 4000),
  created_at timestamptz not null default now(),
  constraint round_comments_round_fk foreign key (round_id, organization_id) references portal.deliverable_rounds (id, organization_id),
  constraint round_comments_one_author check (num_nonnulls(author_person_id, author_admin_id) = 1)
);
create index round_comments_round_idx on portal.round_comments (round_id, created_at);
alter table portal.round_comments enable row level security;
create trigger round_comments_append_only before update or delete on portal.round_comments
  for each row execute function portal.refuse_change();

create table portal.decisions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  round_id uuid not null,
  outcome text not null check (outcome in ('approved', 'changes_requested')),
  decided_by_person_id uuid not null references portal.people (id),
  decided_at timestamptz not null default now(),
  -- the approver's comment that came with the decision, if any
  comment_id uuid references portal.round_comments (id),
  constraint decisions_round_fk foreign key (round_id, organization_id) references portal.deliverable_rounds (id, organization_id),
  constraint decisions_one_per_round unique (round_id)
);
alter table portal.decisions enable row level security;
create trigger decisions_append_only before update or delete on portal.decisions
  for each row execute function portal.refuse_change();

-- ------------------------------------------------------------------ helpers

-- Rounds as the screens need them, now with the comments and the decision.
create or replace function portal.rounds_of(deliverable uuid) returns jsonb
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
      'firstViewedAt', (select min(v.first_viewed_at) from portal.round_views v where v.round_id = r.id),
      'decision', (select jsonb_build_object('outcome', x.outcome, 'decidedAt', x.decided_at)
                     from portal.decisions x where x.round_id = r.id),
      'comments', (select coalesce(jsonb_agg(jsonb_build_object(
                       'id', c.id,
                       'authorKind', case when c.author_admin_id is not null then 'owner' else 'client' end,
                       'authorName', case when c.author_person_id is not null then nullif(pe.display_name, '') end,
                       'body', c.body, 'createdAt', c.created_at) order by c.created_at, c.id), '[]'::jsonb)
                     from portal.round_comments c
                     left join portal.people pe on pe.id = c.author_person_id
                    where c.round_id = r.id)
    ) order by r.round_no), '[]'::jsonb)
    from portal.deliverable_rounds r
    left join portal.documents d on d.id = r.document_id
   where r.deliverable_id = deliverable;
$$;

-- The client's list also says whether this person is the one who decides.
create or replace function portal.client_list_deliverables(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (select jsonb_build_object('phase', pr.phase, 'projectName', pr.name, 'isApprover', pr.approver_person_id = pe.id,
              'deliverables', case when pr.phase = 'onboarding' then '[]'::jsonb else portal.deliverables_of(pr.id) end)
       from portal.people pe
       join portal.projects pr on pr.organization_id = pe.organization_id
      where pe.id = (p ->> 'personId')::uuid and pe.active
      order by (pr.phase <> 'closed') desc, pr.created_at desc
      limit 1),
    jsonb_build_object('phase', null, 'projectName', null, 'isApprover', false, 'deliverables', '[]'::jsonb));
$$;

-- ----------------------------------------------------------------- client side

-- The approver decides the open round. outcome: approved | changes_requested (a comment is then required).
create function portal.client_decide_round(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  outcome text := p ->> 'outcome';
  note text := nullif(btrim(coalesce(p ->> 'comment', '')), '');
  r portal.deliverable_rounds;
  d portal.deliverables;
  pr portal.projects;
  cid uuid;
  org_name text;
begin
  if outcome not in ('approved', 'changes_requested') then perform portal.err('invalid_input'); end if;
  if outcome = 'changes_requested' and note is null then perform portal.err('comment_required'); end if;
  if note is not null and length(note) > 4000 then perform portal.err('invalid_input'); end if;
  select x.* into r
    from portal.deliverable_rounds x
    join portal.people pe on pe.organization_id = x.organization_id
   where x.id = (p ->> 'roundId')::uuid and pe.id = person and pe.active
   for update of x;
  if not found then perform portal.err('not_found'); end if;
  select * into d from portal.deliverables where id = r.deliverable_id for update;
  select * into pr from portal.projects where id = d.project_id;
  if pr.approver_person_id is distinct from person then perform portal.err('not_approver'); end if;
  if pr.phase <> 'project' then perform portal.err('wrong_phase'); end if;
  if r.frozen_at is not null or d.status <> 'in_review' then perform portal.err('round_closed'); end if;
  if note is not null then
    insert into portal.round_comments (organization_id, round_id, author_person_id, body, created_at)
    values (r.organization_id, r.id, person, note, portal.p_now(p)) returning id into cid;
  end if;
  insert into portal.decisions (organization_id, round_id, outcome, decided_by_person_id, decided_at, comment_id)
  values (r.organization_id, r.id, outcome, person, portal.p_now(p), cid);
  update portal.deliverable_rounds set frozen_at = portal.p_now(p) where id = r.id;
  if outcome = 'approved' then
    update portal.deliverables set status = 'approved', approved_at = portal.p_now(p), updated_at = portal.p_now(p) where id = d.id;
  else
    update portal.deliverables set status = 'waiting_owner', updated_at = portal.p_now(p) where id = d.id;
  end if;
  perform portal.log_person_activity(r.organization_id, person,
    case when outcome = 'approved' then 'round_approved' else 'round_changes_requested' end, 'deliverable', d.id,
    jsonb_build_object('title', d.title, 'round', r.round_no));
  select name into org_name from portal.organizations where id = r.organization_id;
  return portal.client_list_deliverables(jsonb_build_object('personId', person))
    || jsonb_build_object('event', jsonb_build_object('outcome', outcome, 'title', d.title, 'round', r.round_no,
         'organizationId', r.organization_id, 'organizationName', org_name));
end;
$$;

-- Anyone on the client team comments on the open round.
create function portal.client_add_round_comment(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  text_body text := btrim(coalesce(p ->> 'body', ''));
  r portal.deliverable_rounds;
  d portal.deliverables;
begin
  if text_body = '' or length(text_body) > 4000 then perform portal.err('invalid_input'); end if;
  select x.* into r
    from portal.deliverable_rounds x
    join portal.people pe on pe.organization_id = x.organization_id
   where x.id = (p ->> 'roundId')::uuid and pe.id = person and pe.active
   for update of x;
  if not found then perform portal.err('not_found'); end if;
  if r.frozen_at is not null then perform portal.err('round_closed'); end if;
  select * into d from portal.deliverables where id = r.deliverable_id;
  insert into portal.round_comments (organization_id, round_id, author_person_id, body, created_at)
  values (r.organization_id, r.id, person, text_body, portal.p_now(p));
  perform portal.log_person_activity(r.organization_id, person, 'comment_added', 'deliverable', d.id,
    jsonb_build_object('title', d.title, 'round', r.round_no));
  return portal.client_list_deliverables(jsonb_build_object('personId', person));
end;
$$;

-- ----------------------------------------------------------------- owner side

-- The owner comments on the open round (for example to answer a question before the decision).
create function portal.admin_add_round_comment(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  text_body text := btrim(coalesce(p ->> 'body', ''));
  r portal.deliverable_rounds;
  d portal.deliverables;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  if text_body = '' or length(text_body) > 4000 then perform portal.err('invalid_input'); end if;
  select * into r from portal.deliverable_rounds where id = (p ->> 'roundId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if r.frozen_at is not null then perform portal.err('round_closed'); end if;
  select * into d from portal.deliverables where id = r.deliverable_id;
  insert into portal.round_comments (organization_id, round_id, author_admin_id, body, created_at)
  values (r.organization_id, r.id, admin_id, text_body, portal.p_now(p));
  perform portal.log_activity(r.organization_id, admin_id, 'comment_added', 'deliverable', d.id,
    jsonb_build_object('title', d.title, 'round', r.round_no));
  return portal.deliverables_of(d.project_id);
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
