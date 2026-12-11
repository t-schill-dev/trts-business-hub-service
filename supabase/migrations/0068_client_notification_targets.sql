-- Client notifications: each item says which step, deliverable or requirement it belongs to (targetId), so the
-- staff screen can open exactly that place. The old DB-built link pointed at a page that does not exist and is gone.
-- Only this one read function is replaced; nothing is stored or changed.

create or replace function portal.admin_client_items(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  at_time timestamptz := portal.p_now(p);
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  return (
    with items as (
      select x.id, x.organization_id, x.area, x.context, x.body, x.created_at, x.author_name, o.name as org_name, t.target_id,
             coalesce(st.is_read, x.created_at <= coalesce(r.seen_at, '-infinity'::timestamptz)) as is_read
        from portal.inbox_comments() x
        join portal.organizations o on o.id = x.organization_id
        left join (
          select c.id, null::uuid as target_id from portal.project_comments c
          union all select c.id, c.step_id from portal.step_comments c
          union all select c.id, r.deliverable_id from portal.round_comments c join portal.deliverable_rounds r on r.id = c.round_id
          union all select c.id, c.requirement_id from portal.requirement_comments c
        ) t on t.id = x.id
        left join portal.client_item_states st on st.admin_id = me and st.comment_id = x.id
        left join portal.client_inbox_reads r on r.admin_id = me and r.organization_id = x.organization_id
       where x.from_client
         and x.created_at > at_time - interval '60 days'
         and not coalesce(st.is_deleted, false)
    )
    select jsonb_build_object(
      'unread', (select count(*) from items where not is_read),
      'items', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'id', s.id, 'organizationId', s.organization_id, 'organizationName', s.org_name,
                 'area', s.area, 'context', s.context, 'authorName', s.author_name,
                 'preview', left(regexp_replace(s.body, '\s+', ' ', 'g'), 160),
                 'createdAt', s.created_at, 'read', s.is_read,
                 'targetId', s.target_id) order by s.created_at desc, s.id)
          from (select * from items order by created_at desc, id limit 200) s), '[]'::jsonb)));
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
