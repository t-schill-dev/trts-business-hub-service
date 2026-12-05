-- Approval record export (R38). DRAFT until the owner approves; do not apply before then.
-- One function for the owner's CSV: a client's approvals of deliverable rounds (who, what, when, round
-- number, outcome, the exact link or file shown, the approver's note), the change requests with the
-- impact note the approver saw, and the activity log. The export is itself written to the activity log.
-- Adds one function. Replaces nothing; no table or row changes. Apply after 0055.
--  - The approver's note is included because the owner needs the full record; it is never emailed.
--  - The activity log rows carry only event, who, target type and time, never the details column.

create function portal.admin_export_approvals(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  org_row portal.organizations;
  result jsonb;
begin
  perform portal.require_owner(admin_id);
  select * into org_row from portal.organizations where id = org;
  if not found then perform portal.err('not_found'); end if;
  select coalesce(jsonb_agg(x.row order by x.at, x.ord), '[]'::jsonb) into result from (
    select dec.decided_at as at, 1 as ord, jsonb_build_object(
             'section', 'Approval', 'when', dec.decided_at, 'who', coalesce(nullif(pe.display_name, ''), pe.email),
             'what', d.title, 'round', r.round_no, 'result', dec.outcome,
             'shown', coalesce(r.link_url, doc.display_name), 'note', cm.body) as row
      from portal.decisions dec
      join portal.deliverable_rounds r on r.id = dec.round_id
      join portal.deliverables d on d.id = r.deliverable_id
      join portal.people pe on pe.id = dec.decided_by_person_id
      left join portal.documents doc on doc.id = r.document_id
      left join portal.round_comments cm on cm.id = dec.comment_id
     where dec.organization_id = org
    union all
    select rd.decided_at, 2, jsonb_build_object(
             'section', 'Change request', 'when', rd.decided_at, 'who', coalesce(nullif(pe.display_name, ''), pe.email),
             'what', 'CR-' || rd.cr_number || ' ' || left(rq.body, 80), 'round', null, 'result', rd.outcome,
             'shown', null, 'note', rd.impact_note)
      from portal.requirement_decisions rd
      join portal.requirements rq on rq.id = rd.requirement_id
      join portal.people pe on pe.id = rd.decided_by_person_id
     where rd.organization_id = org
    union all
    select al.created_at, 3, jsonb_build_object(
             'section', 'Activity', 'when', al.created_at,
             'who', coalesce((select coalesce(nullif(pe.display_name, ''), pe.email) from portal.people pe where pe.id = al.actor_person_id),
                             case when al.actor_admin_id is not null then 'Owner or assistant' else 'System' end),
             'what', al.event, 'round', null, 'result', al.target_type, 'shown', null, 'note', null)
      from portal.activity_log al where al.organization_id = org
  ) x;
  perform portal.log_activity(org, admin_id, 'approvals_exported', 'organization', org, jsonb_build_object('rows', jsonb_array_length(result)));
  return jsonb_build_object('organizationName', org_row.name, 'rows', result);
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
