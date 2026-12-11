-- Recovery codes for admin sign-in (plan section 12.6a). One-time codes shown
-- once at setup. Only keyed hashes are stored, never the codes. Using a valid
-- code removes every unused code (the API then removes the lost authenticators
-- and the admin sets up a new one and makes a fresh set). Five wrong tries in
-- 15 minutes lock recovery for that admin for 15 minutes.
-- Nothing is written to sign_in_log (owner decision, 4 December 2026).

create table portal.admin_recovery_codes (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references portal.admins (id) on delete cascade,
  code_hash text not null,
  created_at timestamptz not null default now(),
  unique (admin_id, code_hash)
);

create table portal.admin_recovery_attempts (
  id bigint generated always as identity primary key,
  admin_id uuid not null references portal.admins (id) on delete cascade,
  created_at timestamptz not null default now()
);
create index admin_recovery_attempts_idx on portal.admin_recovery_attempts (admin_id, created_at);

alter table portal.admin_recovery_codes enable row level security;
alter table portal.admin_recovery_attempts enable row level security;

-- p: { adminId, hashes: [text, ...], now }. Replaces the whole set.
create function portal.recovery_codes_replace(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_admin uuid := (p ->> 'adminId')::uuid;
  v_at timestamptz := portal.p_now(p);
  h text;
begin
  if jsonb_typeof(p -> 'hashes') is distinct from 'array' or jsonb_array_length(p -> 'hashes') not between 1 and 20 then
    perform portal.err('invalid_input');
  end if;
  delete from portal.admin_recovery_codes where admin_id = v_admin;
  for h in select jsonb_array_elements_text(p -> 'hashes') loop
    insert into portal.admin_recovery_codes (admin_id, code_hash, created_at) values (v_admin, h, v_at);
  end loop;
  return jsonb_build_object('ok', true);
end;
$$;

-- p: { adminId }. How many unused codes are left, and when the set was made.
create function portal.recovery_codes_status(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('remaining', count(*), 'createdAt', max(created_at))
    from portal.admin_recovery_codes where admin_id = (p ->> 'adminId')::uuid;
$$;

-- p: { adminId, hash, now }. result: ok (all codes voided), invalid, or locked.
create function portal.recovery_code_use(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_admin uuid := (p ->> 'adminId')::uuid;
  v_at timestamptz := portal.p_now(p);
  v_tries integer;
begin
  -- One try at a time per admin, so parallel guesses cannot beat the limit.
  perform pg_advisory_xact_lock(hashtextextended(v_admin::text, 42));
  select count(*) into v_tries from portal.admin_recovery_attempts
   where admin_id = v_admin and created_at > v_at - interval '15 minutes';
  if v_tries >= 5 then
    return jsonb_build_object('result', 'locked');
  end if;
  if exists (select 1 from portal.admin_recovery_codes where admin_id = v_admin and code_hash = p ->> 'hash') then
    delete from portal.admin_recovery_codes where admin_id = v_admin;
    delete from portal.admin_recovery_attempts where admin_id = v_admin;
    return jsonb_build_object('result', 'ok');
  end if;
  insert into portal.admin_recovery_attempts (admin_id, created_at) values (v_admin, v_at);
  return jsonb_build_object('result', 'invalid');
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
    grant usage, select on all sequences in schema portal to service_role;
  end if;
end
$$;
