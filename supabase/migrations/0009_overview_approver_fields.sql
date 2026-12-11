-- Home overview: say which open steps are for the named approver
-- (handover from trts-client-portal-web, 18 November 2026).
--
-- A team member who is not the approver must never be asked to do the
-- approver's step. The rules, all decided here from the session's person id:
--   nextStep           the first open step for this person (unchanged: it was
--                      already for_you only).
--   approverStep       when this person has nothing open of their own, the
--                      first open step waiting on the approver, so Home can say
--                      who has it. Null for the approver, and null whenever
--                      nextStep is set.
--   waitingOnYou       this person's open steps, without nextStep (Home shows
--                      that one on the card).
--   waitingOnApprover  open steps only the approver can do, without
--                      approverStep. Always empty for the approver.
--   waitingOnOwner     unchanged.
-- Every list item now carries type and linkSlot, so Home can say what the
-- owner is doing ("Confirming your deposit payment") without GET /me/steps.

create or replace function portal.client_overview(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  person_id uuid := (p ->> 'personId')::uuid;
  pr portal.projects;
  org_name text;
  rows jsonb;
  next_id uuid;
  approver_id uuid;
begin
  select * into pr from portal.person_project(person_id);
  if pr.id is null then
    return jsonb_build_object('project', null);
  end if;
  select o.name into org_name from portal.organizations o where o.id = pr.organization_id;

  -- One pass over the client's steps, in order.
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', (r.step).id, 'title', (r.step).title, 'body', (r.step).body,
           'type', (r.step).type, 'link', (r.step).link, 'linkSlot', (r.step).link_slot,
           'state', r.state, 'signingProvider', (r.step).signing_provider,
           'forYou', r.for_you,
           'open', r.state in ('not_started', 'in_progress'))
         order by (r.step).sort_order), '[]'::jsonb)
    into rows
    from portal.client_step_rows(pr, person_id) r;

  select (x ->> 'id')::uuid into next_id
    from jsonb_array_elements(rows) with ordinality as e(x, n)
   where (x ->> 'open')::boolean and (x ->> 'forYou')::boolean
   order by n limit 1;

  if next_id is null then
    select (x ->> 'id')::uuid into approver_id
      from jsonb_array_elements(rows) with ordinality as e(x, n)
     where (x ->> 'open')::boolean and not (x ->> 'forYou')::boolean
     order by n limit 1;
  end if;

  return jsonb_build_object(
    'project', jsonb_build_object(
      'name', pr.name, 'phase', pr.phase, 'organizationName', org_name,
      'isApprover', pr.approver_person_id = person_id),
    'nextStep', (select x - 'forYou' - 'open' from jsonb_array_elements(rows) x
                  where (x ->> 'id')::uuid = next_id),
    'approverStep', (select x - 'forYou' - 'open' from jsonb_array_elements(rows) x
                      where (x ->> 'id')::uuid = approver_id),
    'stepsDone', (select count(*) from jsonb_array_elements(rows) x
                   where x ->> 'state' in ('done', 'skipped')),
    'stepsTotal', jsonb_array_length(rows),
    'waitingOnYou', portal.overview_refs(rows, true, next_id),
    'waitingOnApprover', portal.overview_refs(rows, false, approver_id),
    'waitingOnOwner', coalesce((select jsonb_agg(jsonb_build_object(
                                  'id', x -> 'id', 'title', x -> 'title',
                                  'type', x -> 'type', 'linkSlot', x -> 'linkSlot') order by n)
                                  from jsonb_array_elements(rows) with ordinality as e(x, n)
                                 where x ->> 'state' = 'waiting_on_owner'), '[]'::jsonb));
end;
$$;

-- Open steps for (or not for) this person, as list items, leaving out the one
-- already shown on Home's card.
create function portal.overview_refs(rows jsonb, for_you boolean, shown uuid)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', x -> 'id', 'title', x -> 'title', 'type', x -> 'type', 'linkSlot', x -> 'linkSlot')
         order by n), '[]'::jsonb)
    from jsonb_array_elements(rows) with ordinality as e(x, n)
   where (x ->> 'open')::boolean
     and (x ->> 'forYou')::boolean = for_you
     and (shown is null or (x ->> 'id')::uuid <> shown);
$$;

-- Same grants as 0005: only the API's service role may run it.
revoke all on function portal.overview_refs(jsonb, boolean, uuid) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function portal.overview_refs(jsonb, boolean, uuid) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function portal.overview_refs(jsonb, boolean, uuid) to service_role;
  end if;
end
$$;
