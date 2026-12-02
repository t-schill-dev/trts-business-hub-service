-- New steps take their "sent" and "done" times from the app's clock (the same
-- `now` every other admin function gets) instead of the database clock, so
-- monthly signing counts are the same in production and in tests on any day.
-- Behaviour in production does not change: the app clock is the real time.
-- No data is touched.

drop function portal.insert_steps(uuid, jsonb);

create function portal.insert_steps(project uuid, items jsonb, at timestamptz default null) returns void
language plpgsql
set search_path = ''
as $$
declare
  item jsonb;
  n integer := 0;
  v_link text;
  v_type text;
  v_slot text;
  v_at timestamptz := coalesce(at, now());
begin
  if jsonb_typeof(items) is distinct from 'array' then
    perform portal.err('invalid_steps');
  end if;
  for item in select value from jsonb_array_elements(items) loop
    n := n + 1;
    v_type := item ->> 'type';
    v_slot := item ->> 'linkSlot';
    v_link := nullif(trim(coalesce(item ->> 'link', '')), '');
    insert into portal.steps (project_id, type, for_whom, title, body, link, link_slot, sort_order,
                              status, completed_at, signing_provider, link_sent_at)
    values (
      project, v_type, coalesce(item ->> 'forWhom', 'client_team'), item ->> 'title',
      coalesce(item ->> 'body', ''), v_link, v_slot, n,
      case when v_type = 'info' then 'done' else 'open' end,
      case when v_type = 'info' then v_at end,
      case when v_slot = 'agreement' and v_link is not null
           then coalesce(item ->> 'signingProvider', 'pandadoc') end,
      case when v_slot = 'agreement' and v_link is not null then v_at end
    );
  end loop;

  update portal.steps k
     set unlocks_after_step_id = (
       select d.id from portal.steps d
        where d.project_id = project and d.link_slot = 'deposit_invoice'
        order by d.sort_order limit 1)
   where k.project_id = project and k.link_slot = 'kickoff';
end;
$$;

-- The two functions that create a client's steps pass the app clock along.
-- Their definitions are rewritten in place (only that one call changes).
do $$
declare
  fn text;
  def text;
  old_call constant text := 'portal.insert_steps(project_id, coalesce(p -> ''steps'', ''[]''::jsonb))';
  new_call constant text := 'portal.insert_steps(project_id, coalesce(p -> ''steps'', ''[]''::jsonb), portal.p_now(p))';
begin
  foreach fn in array array['portal.admin_create_client(jsonb)', 'portal.crm_invite_lead(jsonb)'] loop
    def := pg_get_functiondef(fn::regprocedure);
    if position(old_call in def) = 0 then
      raise exception 'insert_steps call not found in %', fn;
    end if;
    execute replace(def, old_call, new_call);
  end loop;
end $$;

-- Only the API's service role may call it (same as every other portal function).
revoke all on function portal.insert_steps(uuid, jsonb, timestamptz) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function portal.insert_steps(uuid, jsonb, timestamptz) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function portal.insert_steps(uuid, jsonb, timestamptz) to service_role;
  end if;
end $$;
