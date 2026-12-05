-- Requirements and change requests (Phase 6b). DRAFT until the owner approves; do not apply before then.
-- The client adds what they want built (text, optional https links or files already in Files, optional
-- deliverable). The owner triages: New, Small, In scope, Change request, Done. A change request gets a
-- number per project (CR-1, CR-2) and the owner's impact note (extra time and price, free text). Only the
-- project's named approver approves it; work counts as authorized only after that.
-- Adds four tables and the functions below. Replaces nothing; no existing row changes.
--  - CR numbers are assigned inside admin_triage_requirement while the project row is locked, so two calls
--    cannot take the same number. A unique key is the backstop. A number is never reused.
--  - The decision is append-only (never changed or deleted) and keeps the exact impact note the approver saw.
--  - Comments and attachments are never edited or deleted.
--  - A client sees only their own organization's requirements; the impact note shows only on a change request.
--  - The assistant reads only (route rule). Every write is logged.

create table portal.requirements (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  project_id uuid not null,
  deliverable_id uuid references portal.deliverables (id),
  submitted_by_person_id uuid not null references portal.people (id),
  body text not null check (length(body) between 1 and 4000),
  status text not null default 'new' check (status in ('new', 'small', 'in_scope', 'change_request', 'done')),
  cr_number integer check (cr_number is null or cr_number > 0),
  impact_note text check (impact_note is null or length(impact_note) between 1 and 4000),
  approved_by_person_id uuid references portal.people (id),
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint requirements_project_fk foreign key (project_id, organization_id) references portal.projects (id, organization_id),
  constraint requirements_cr_unique unique (project_id, cr_number),
  constraint requirements_id_org_key unique (id, organization_id),
  constraint requirements_cr_has_note check (cr_number is null or impact_note is not null),
  constraint requirements_approval_pair check ((approved_by_person_id is null) = (approved_at is null)),
  constraint requirements_approved_is_cr check (approved_at is null or cr_number is not null)
);
create index requirements_project_idx on portal.requirements (project_id, created_at);
create index requirements_org_idx on portal.requirements (organization_id, status);
alter table portal.requirements enable row level security;

create table portal.requirement_attachments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  requirement_id uuid not null,
  link text check (link is null or (link ~ '^https://' and length(link) <= 2000)),
  document_id uuid references portal.documents (id),
  created_at timestamptz not null default now(),
  constraint requirement_attachments_req_fk foreign key (requirement_id, organization_id) references portal.requirements (id, organization_id),
  constraint requirement_attachments_one_kind check (num_nonnulls(link, document_id) = 1)
);
create index requirement_attachments_req_idx on portal.requirement_attachments (requirement_id, created_at);
alter table portal.requirement_attachments enable row level security;
create trigger requirement_attachments_append_only before update or delete on portal.requirement_attachments
  for each row execute function portal.refuse_change();

create table portal.requirement_comments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  requirement_id uuid not null,
  author_person_id uuid references portal.people (id),
  author_admin_id uuid references portal.admins (id),
  body text not null check (length(body) between 1 and 4000),
  created_at timestamptz not null default now(),
  constraint requirement_comments_req_fk foreign key (requirement_id, organization_id) references portal.requirements (id, organization_id),
  constraint requirement_comments_one_author check (num_nonnulls(author_person_id, author_admin_id) = 1)
);
create index requirement_comments_req_idx on portal.requirement_comments (requirement_id, created_at);
alter table portal.requirement_comments enable row level security;
create trigger requirement_comments_append_only before update or delete on portal.requirement_comments
  for each row execute function portal.refuse_change();

-- One approval per change request, kept with the impact note exactly as the approver saw it.
create table portal.requirement_decisions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  requirement_id uuid not null,
  outcome text not null check (outcome = 'approved'),
  cr_number integer not null,
  impact_note text not null,
  decided_by_person_id uuid not null references portal.people (id),
  decided_at timestamptz not null default now(),
  constraint requirement_decisions_req_fk foreign key (requirement_id, organization_id) references portal.requirements (id, organization_id),
  constraint requirement_decisions_one_per_requirement unique (requirement_id)
);
alter table portal.requirement_decisions enable row level security;
create trigger requirement_decisions_append_only before update or delete on portal.requirement_decisions
  for each row execute function portal.refuse_change();

-- ------------------------------------------------------------------ helpers

-- A file attached to a requirement must be this organization's and ready.
create function portal.requirement_document_ok(doc uuid, org uuid) returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from portal.documents d where d.id = doc and d.organization_id = org and d.status = 'ready');
$$;

-- One requirement in the shape both screens read.
create function portal.requirement_json(r portal.requirements) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', r.id, 'organizationId', r.organization_id, 'organizationName', o.name,
    'projectId', r.project_id, 'projectName', pr.name,
    'deliverableId', r.deliverable_id, 'deliverableTitle', d.title,
    'body', r.body, 'status', r.status,
    'crNumber', r.cr_number, 'crLabel', case when r.cr_number is null then null else 'CR-' || r.cr_number end,
    'impactNote', case when r.cr_number is null then null else r.impact_note end,
    'awaitingApprover', (r.status = 'change_request' and r.approved_at is null),
    'approvedAt', r.approved_at, 'approvedByName', nullif(ap.display_name, ''),
    'submittedByName', nullif(sp.display_name, ''),
    'createdAt', r.created_at,
    'attachments', (select coalesce(jsonb_agg(jsonb_build_object(
                      'id', a.id, 'link', a.link,
                      'document', case when doc.id is null then null else jsonb_build_object('id', doc.id, 'name', doc.display_name) end)
                      order by a.created_at, a.id), '[]'::jsonb)
                      from portal.requirement_attachments a
                      left join portal.documents doc on doc.id = a.document_id
                     where a.requirement_id = r.id),
    'comments', (select coalesce(jsonb_agg(jsonb_build_object(
                   'id', c.id,
                   'authorKind', case when c.author_admin_id is not null then 'owner' else 'client' end,
                   'authorName', case when c.author_person_id is not null then nullif(pe.display_name, '') end,
                   'body', c.body, 'createdAt', c.created_at) order by c.created_at, c.id), '[]'::jsonb)
                   from portal.requirement_comments c
                   left join portal.people pe on pe.id = c.author_person_id
                  where c.requirement_id = r.id))
  from portal.organizations o
  join portal.projects pr on pr.id = r.project_id
  left join portal.deliverables d on d.id = r.deliverable_id
  left join portal.people ap on ap.id = r.approved_by_person_id
  left join portal.people sp on sp.id = r.submitted_by_person_id
  where o.id = r.organization_id;
$$;

-- The client's list: their current project's requirements, newest first, and whether this person approves.
create function portal.client_requirements_of(person uuid) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  pr portal.projects := portal.client_project_of(person);
begin
  if pr.id is null then
    return jsonb_build_object('projectName', null, 'phase', null, 'isApprover', false, 'requirements', '[]'::jsonb);
  end if;
  return jsonb_build_object('projectName', pr.name, 'phase', pr.phase, 'isApprover', pr.approver_person_id = person,
    'requirements', coalesce((
      select jsonb_agg(portal.requirement_json(r) - 'organizationId' - 'organizationName' - 'projectId' - 'projectName'
               order by r.created_at desc, r.id)
        from portal.requirements r where r.project_id = pr.id and r.organization_id = pr.organization_id), '[]'::jsonb));
end;
$$;

-- ----------------------------------------------------------------- client side

create function portal.client_list_requirements(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not exists (select 1 from portal.people where id = (p ->> 'personId')::uuid and active) then perform portal.err('forbidden'); end if;
  return portal.client_requirements_of((p ->> 'personId')::uuid);
end;
$$;

-- Anyone on the client team adds a requirement: text, optional https links, optional files, optional deliverable.
create function portal.client_add_requirement(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  txt text := btrim(coalesce(p ->> 'body', ''));
  deliv uuid := nullif(p ->> 'deliverableId', '')::uuid;
  pr portal.projects := portal.client_project_of(person);
  r portal.requirements;
  item text;
begin
  if pr.id is null then perform portal.err('not_found'); end if;
  if txt = '' or length(txt) > 4000 then perform portal.err('invalid_input'); end if;
  if pr.phase = 'closed' then perform portal.err('wrong_phase'); end if;
  if deliv is not null and not exists (select 1 from portal.deliverables where id = deliv and project_id = pr.id) then
    perform portal.err('not_found');
  end if;
  for item in select jsonb_array_elements_text(coalesce(p -> 'links', '[]'::jsonb)) loop
    if item !~ '^https://' or length(item) > 2000 then perform portal.err('link_not_allowed'); end if;
  end loop;
  for item in select jsonb_array_elements_text(coalesce(p -> 'documentIds', '[]'::jsonb)) loop
    if not portal.requirement_document_ok(item::uuid, pr.organization_id) then perform portal.err('not_found'); end if;
  end loop;
  insert into portal.requirements (organization_id, project_id, deliverable_id, submitted_by_person_id, body, created_at, updated_at)
  values (pr.organization_id, pr.id, deliv, person, txt, portal.p_now(p), portal.p_now(p))
  returning * into r;
  for item in select jsonb_array_elements_text(coalesce(p -> 'links', '[]'::jsonb)) loop
    insert into portal.requirement_attachments (organization_id, requirement_id, link, created_at)
    values (r.organization_id, r.id, item, portal.p_now(p));
  end loop;
  for item in select jsonb_array_elements_text(coalesce(p -> 'documentIds', '[]'::jsonb)) loop
    insert into portal.requirement_attachments (organization_id, requirement_id, document_id, created_at)
    values (r.organization_id, r.id, item::uuid, portal.p_now(p));
  end loop;
  perform portal.log_person_activity(r.organization_id, person, 'requirement_added', 'requirement', r.id,
    jsonb_build_object('project', pr.name));
  return portal.client_requirements_of(person);
end;
$$;

create function portal.client_add_requirement_comment(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  txt text := btrim(coalesce(p ->> 'body', ''));
  r portal.requirements;
  ph text;
begin
  if txt = '' or length(txt) > 4000 then perform portal.err('invalid_input'); end if;
  select x.* into r
    from portal.requirements x
    join portal.people pe on pe.organization_id = x.organization_id
   where x.id = (p ->> 'requirementId')::uuid and pe.id = person and pe.active
   for update of x;
  if not found then perform portal.err('not_found'); end if;
  select phase into ph from portal.projects where id = r.project_id;
  if ph = 'closed' then perform portal.err('wrong_phase'); end if;
  insert into portal.requirement_comments (organization_id, requirement_id, author_person_id, body, created_at)
  values (r.organization_id, r.id, person, txt, portal.p_now(p));
  perform portal.log_person_activity(r.organization_id, person, 'comment_added', 'requirement', r.id,
    jsonb_build_object('crNumber', r.cr_number));
  return portal.client_requirements_of(person);
end;
$$;

-- Only the project's named approver approves a change request (same rule as a deliverable round, 0050).
create function portal.client_approve_requirement(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  r portal.requirements;
  pr portal.projects;
begin
  select x.* into r
    from portal.requirements x
    join portal.people pe on pe.organization_id = x.organization_id
   where x.id = (p ->> 'requirementId')::uuid and pe.id = person and pe.active
   for update of x;
  if not found then perform portal.err('not_found'); end if;
  select * into pr from portal.projects where id = r.project_id;
  if pr.approver_person_id is distinct from person then perform portal.err('not_approver'); end if;
  if r.approved_at is not null then return portal.client_requirements_of(person); end if;
  if r.status <> 'change_request' then perform portal.err('wrong_phase'); end if;
  if pr.phase = 'closed' then perform portal.err('wrong_phase'); end if;
  insert into portal.requirement_decisions (organization_id, requirement_id, outcome, cr_number, impact_note, decided_by_person_id, decided_at)
  values (r.organization_id, r.id, 'approved', r.cr_number, r.impact_note, person, portal.p_now(p));
  update portal.requirements
     set approved_by_person_id = person, approved_at = portal.p_now(p), updated_at = portal.p_now(p)
   where id = r.id;
  perform portal.log_person_activity(r.organization_id, person, 'change_request_approved', 'requirement', r.id,
    jsonb_build_object('crNumber', r.cr_number, 'impactNote', r.impact_note));
  return portal.client_requirements_of(person);
end;
$$;

-- ----------------------------------------------------------------- owner side

-- Every client's requirements, or one client's (organizationId) or one project's (projectId). Open first.
create function portal.admin_list_requirements(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  org uuid := nullif(p ->> 'organizationId', '')::uuid;
  proj uuid := nullif(p ->> 'projectId', '')::uuid;
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('requirements', coalesce((
    select jsonb_agg(portal.requirement_json(r)
             order by (r.status = 'done'), (r.status = 'change_request' and r.approved_at is null) desc,
                      (r.status = 'new') desc, r.created_at desc, r.id)
      from portal.requirements r
     where (org is null or r.organization_id = org) and (proj is null or r.project_id = proj)), '[]'::jsonb));
end;
$$;

-- Set the status. A change request needs the impact note and gets the project's next number the first time.
-- Once approved, the note and number are fixed and the only move left is Done.
create function portal.admin_triage_requirement(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  target text := p ->> 'status';
  note text := nullif(btrim(coalesce(p ->> 'impactNote', '')), '');
  r portal.requirements;
  pr portal.projects;
  num integer;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  if target is null or target not in ('new', 'small', 'in_scope', 'change_request', 'done') then perform portal.err('invalid_input'); end if;
  if note is not null and length(note) > 4000 then perform portal.err('invalid_input'); end if;
  select * into r from portal.requirements where id = (p ->> 'requirementId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  -- the project row is the lock that orders CR numbers; then the requirement is read again under its own lock
  select * into pr from portal.projects where id = r.project_id for update;
  select * into r from portal.requirements where id = r.id for update;
  if r.approved_at is not null then
    if target not in ('change_request', 'done') then perform portal.err('cr_approved'); end if;
    if note is not null and note is distinct from r.impact_note then perform portal.err('cr_approved'); end if;
    note := r.impact_note;
  end if;
  if target = 'done' and r.status = 'change_request' and r.approved_at is null then perform portal.err('cr_not_approved'); end if;
  note := coalesce(note, r.impact_note);
  num := r.cr_number;
  if target = 'change_request' then
    if note is null then perform portal.err('impact_note_required'); end if;
    if num is null then
      select coalesce(max(cr_number), 0) + 1 into num from portal.requirements where project_id = r.project_id;
    end if;
  end if;
  update portal.requirements
     set status = target, cr_number = num, impact_note = note, updated_at = portal.p_now(p)
   where id = r.id returning * into r;
  perform portal.log_activity(r.organization_id, admin_id, 'requirement_status', 'requirement', r.id,
    jsonb_build_object('status', r.status, 'crNumber', r.cr_number));
  return portal.requirement_json(r);
end;
$$;

create function portal.admin_add_requirement_comment(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  txt text := btrim(coalesce(p ->> 'body', ''));
  r portal.requirements;
  ph text;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  if txt = '' or length(txt) > 4000 then perform portal.err('invalid_input'); end if;
  select * into r from portal.requirements where id = (p ->> 'requirementId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  select phase into ph from portal.projects where id = r.project_id;
  if ph = 'closed' then perform portal.err('wrong_phase'); end if;
  insert into portal.requirement_comments (organization_id, requirement_id, author_admin_id, body, created_at)
  values (r.organization_id, r.id, admin_id, txt, portal.p_now(p));
  perform portal.log_activity(r.organization_id, admin_id, 'comment_added', 'requirement', r.id,
    jsonb_build_object('crNumber', r.cr_number));
  return portal.requirement_json(r);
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
