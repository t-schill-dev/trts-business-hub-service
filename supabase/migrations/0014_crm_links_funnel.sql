-- CRM: tracked links and the funnel. A tracked link is a named tag (for example
-- "linkedin-post-accessibility") that the website form and Cal.com booking carry
-- through, so a lead can be labeled with the post it came from. The funnel
-- counts deals by source and stage. Same rules as the rest of the portal: deny
-- by default, only the API (service role) reads and writes, owner-only writes.

create table portal.crm_links (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 60),
  label text not null check (length(trim(label)) between 1 and 60),
  created_by uuid references portal.admins (id),
  created_at timestamptz not null default now()
);
alter table portal.crm_links enable row level security;

create function portal.crm_add_link(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  new_id uuid;
begin
  perform portal.require_owner(admin_id);
  if length(trim(coalesce(p ->> 'label', ''))) = 0 then raise exception 'portal:invalid_input'; end if;
  if exists (select 1 from portal.crm_links where slug = p ->> 'slug') then
    raise exception 'portal:link_exists';
  end if;
  insert into portal.crm_links (slug, label, created_by)
  values (p ->> 'slug', trim(p ->> 'label'), admin_id)
  returning id into new_id;
  return jsonb_build_object('id', new_id);
end;
$$;

-- Sources as rows, stages as columns, plus the tracked links with their lead counts.
-- A lead's source text is the link's label when it came through a tracked link.
create function portal.crm_funnel(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'sources', coalesce((
      select jsonb_agg(row_to_json(s)::jsonb order by s.total desc, s.source)
      from (
        select coalesce(o.source, 'No source') as source,
          count(*) filter (where d.stage in ('to_contact', 'contacted'))::int as lead,
          count(*) filter (where d.stage in ('meeting_scheduled', 'in_conversation'))::int as meeting,
          count(*) filter (where d.stage = 'proposal_sent')::int as proposal,
          count(*) filter (where d.stage = 'won')::int as won,
          count(*) filter (where d.stage in ('nurture', 'partner_referral', 'lost'))::int as other,
          count(*)::int as total
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id
        group by coalesce(o.source, 'No source')
      ) s
    ), '[]'::jsonb),
    'links', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'slug', l.slug, 'label', l.label, 'createdAt', l.created_at,
        'leads', (select count(*) from portal.organizations o where o.source = l.label)::int)
        order by l.created_at desc)
      from portal.crm_links l
    ), '[]'::jsonb)
  );
$$;

-- ======================================================================= grants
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
