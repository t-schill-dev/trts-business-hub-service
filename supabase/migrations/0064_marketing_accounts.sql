-- Marketing Stage A: the list of the business's social accounts (0064). Applied on UAT on 5 Dec 2026.
-- Plan: docs/phases/marketing-accounts-and-reports-plan-2026-12-05.md part 1, decision log R4 and R5.
-- One table, three functions. The owner writes (checked inside each function); the assistant only reads.
-- Nothing is sent to any platform and no token is stored. status is 'not_connected' for now; Stage B (real
-- connections, after the platform proof) widens that check in its own migration.

create table portal.marketing_accounts (
  id uuid primary key default gen_random_uuid(),
  platform text not null check (platform in ('instagram', 'facebook', 'linkedin_profile', 'linkedin_company', 'other')),
  name text check (name is null or length(btrim(name)) between 1 and 80),
  handle text check (handle is null or length(handle) <= 100),
  url text check (url is null or (url ~ '^https://' and length(url) <= 500)),
  manager text check (manager is null or length(manager) <= 100),
  note text check (note is null or length(note) <= 1000),
  status text not null default 'not_connected' check (status in ('not_connected')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- One account per platform, except Other (any number).
create unique index marketing_accounts_one_per_platform on portal.marketing_accounts (platform) where platform <> 'other';
alter table portal.marketing_accounts enable row level security;

create function portal.marketing_account_json(a portal.marketing_accounts) returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('id', a.id, 'platform', a.platform, 'name', a.name, 'handle', a.handle, 'url', a.url,
    'manager', a.manager, 'note', a.note, 'status', a.status, 'updatedAt', a.updated_at);
$$;

create function portal.marketing_list_accounts(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(portal.marketing_account_json(a) order by
    array_position(array['instagram', 'facebook', 'linkedin_profile', 'linkedin_company', 'other'], a.platform), a.created_at), '[]'::jsonb)
  from portal.marketing_accounts a;
$$;

-- Add or change one account. p: adminId, id (to change), platform, name, handle, url, manager, note.
create function portal.marketing_save_account(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_platform text := p ->> 'platform';
  a portal.marketing_accounts;
  v_url text := nullif(btrim(coalesce(p ->> 'url', '')), '');
begin
  perform portal.require_owner(admin_id);
  if v_platform is null or v_platform not in ('instagram', 'facebook', 'linkedin_profile', 'linkedin_company', 'other') then
    perform portal.err('invalid_input');
  end if;
  if v_platform = 'other' and nullif(btrim(coalesce(p ->> 'name', '')), '') is null then
    perform portal.err('invalid_input');
  end if;
  if v_url is not null and (v_url !~ '^https://' or length(v_url) > 500) then
    perform portal.err('invalid_input');
  end if;
  if v_id is null then
    if v_platform <> 'other' and exists (select 1 from portal.marketing_accounts where platform = v_platform) then
      perform portal.err('already_exists');
    end if;
    insert into portal.marketing_accounts (platform, name, handle, url, manager, note)
    values (v_platform, nullif(btrim(coalesce(p ->> 'name', '')), ''), nullif(btrim(coalesce(p ->> 'handle', '')), ''), v_url,
            nullif(btrim(coalesce(p ->> 'manager', '')), ''), nullif(btrim(coalesce(p ->> 'note', '')), ''))
    returning * into a;
    perform portal.log_activity(null, admin_id, 'marketing_account_added', 'marketing_account', a.id, jsonb_build_object('platform', v_platform));
  else
    update portal.marketing_accounts set
      name = nullif(btrim(coalesce(p ->> 'name', '')), ''), handle = nullif(btrim(coalesce(p ->> 'handle', '')), ''), url = v_url,
      manager = nullif(btrim(coalesce(p ->> 'manager', '')), ''), note = nullif(btrim(coalesce(p ->> 'note', '')), ''),
      updated_at = now()
    where id = v_id and platform = v_platform
    returning * into a;
    if not found then perform portal.err('not_found'); end if;
    perform portal.log_activity(null, admin_id, 'marketing_account_changed', 'marketing_account', a.id, jsonb_build_object('platform', v_platform));
  end if;
  return portal.marketing_account_json(a);
end;
$$;

create function portal.marketing_remove_account(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  v_id uuid := (p ->> 'id')::uuid;
  plat text;
begin
  perform portal.require_owner(admin_id);
  delete from portal.marketing_accounts where id = v_id returning platform into plat;
  if plat is null then perform portal.err('not_found'); end if;
  perform portal.log_activity(null, admin_id, 'marketing_account_removed', 'marketing_account', v_id, jsonb_build_object('platform', plat));
  return jsonb_build_object('ok', true);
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
