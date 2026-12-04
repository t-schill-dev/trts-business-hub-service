-- An invoice step can be sent to the client as an action without a link: the invoice is then a file
-- in the client's Files (some clients sign an ACH form instead of paying through a link).
-- Only the deposit-invoice step is relaxed; every other link step still needs its link first.
-- Replaces portal.admin_send_step_action from 0045 (the only migration that defines it).

create or replace function portal.admin_send_step_action(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  s portal.steps;
  org uuid;
  a portal.actions;
  k text;
begin
  if not exists (select 1 from portal.admins where id = admin_id and active) then perform portal.err('forbidden'); end if;
  select st.* into s from portal.steps st where st.id = (p ->> 'stepId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  select pr.organization_id into org from portal.projects pr where pr.id = s.project_id;
  if s.status <> 'open' or s.type = 'info' then perform portal.err('wrong_step_type'); end if;
  if s.type = 'external_link' and s.link is null and s.link_slot is distinct from 'deposit_invoice' then perform portal.err('link_missing'); end if;
  -- one open action per step
  select x.* into a from portal.actions x where x.step_id = s.id and x.status = 'open' limit 1;
  if found then return portal.action_json(a); end if;
  k := case when s.link_slot = 'deposit_invoice' then 'invoice' when s.type = 'upload_request' then 'documents' else 'other' end;
  insert into portal.actions (organization_id, project_id, kind, title, note, link_url, step_id, created_by_admin, created_at)
  values (org, s.project_id, k, s.title, s.body, s.link, s.id, admin_id, portal.p_now(p))
  returning * into a;
  perform portal.log_activity(org, admin_id, 'action_sent', 'action', a.id, jsonb_build_object('kind', a.kind, 'title', a.title, 'step', s.id));
  return portal.action_json(a);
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
end $$;
