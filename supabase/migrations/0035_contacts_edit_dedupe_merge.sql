-- Contacts: edit an organization, find possible duplicates, merge two records. DRAFT until the owner replies "apply 35".
--  - crm_update_organization: name, source and origin of a contact record (owner only). Stage, category
--    and next follow-up keep their own functions: the category follows the stage.
--  - crm_find_duplicates: records that may be the same company or person. Matches by an email already
--    on a record, by the same company name (ignoring Inc, LLC and similar), or by the same work email
--    domain (free mail providers are never matched by domain). Read only; a warning, never a merge.
--  - crm_merge_organizations: moves everything from one record into another (people on the record,
--    deals, notes, tasks, bookings, proposal files, team comments, history) and removes the emptied
--    record. Refused when the record being merged has portal people or projects, so no portal access
--    or project is lost. Owner only. The merged record's activity history moves with it and a line
--    records the merge. Uses the same transaction-local purge setting as the delete (0034).
-- Adds functions only; no existing row is changed.

create function portal.norm_org_name(t text) returns text
language sql
immutable
set search_path = ''
as $$
  select trim(regexp_replace(
           regexp_replace(lower(coalesce(t, '')), '[^a-z0-9 ]', ' ', 'g'),
           '\m(inc|llc|ltd|corp|co|company|the)\M', ' ', 'g'))
$$;

create function portal.crm_update_organization(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  admin_id uuid := (p ->> 'adminId')::uuid;
  new_name text := trim(p ->> 'name');
begin
  perform portal.require_owner(admin_id);
  if new_name is null or length(new_name) < 1 or length(new_name) > 200 then perform portal.err('invalid_input'); end if;
  if nullif(p ->> 'origin', '') is not null and (p ->> 'origin') not in ('inbound', 'outbound') then
    perform portal.err('invalid_input');
  end if;
  update portal.organizations
     set name = new_name,
         source = nullif(trim(p ->> 'source'), ''),
         origin = nullif(p ->> 'origin', '')
   where id = org_id;
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(org_id, admin_id, 'crm_organization_edited', 'organization', org_id,
    jsonb_build_object('name', new_name));
  return jsonb_build_object('ok', true);
end;
$$;

create function portal.crm_find_duplicates(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  free text[] := array['gmail.com', 'yahoo.com', 'icloud.com', 'outlook.com', 'hotmail.com', 'aol.com',
                       'live.com', 'me.com', 'msn.com', 'proton.me', 'protonmail.com'];
  emails text[] := array(
    select lower(trim(x)) from jsonb_array_elements_text(coalesce(p -> 'emails', '[]'::jsonb)) x
     where trim(x) <> '');
  domains text[] := array(
    select d from (select split_part(e, '@', 2) as d from unnest(emails) e) s
     where d <> '' and d <> all(free));
  nm text := portal.norm_org_name(p ->> 'name');
  excl uuid := nullif(p ->> 'excludeOrganizationId', '')::uuid;
  result jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'organizationId', m.id, 'name', m.name, 'lifecycle', m.lifecycle, 'reasons', to_jsonb(m.reasons))
           order by m.name), '[]'::jsonb)
    into result
    from (
      select o.id, o.name, o.lifecycle,
             array_remove(array[
               case when exists (select 1 from portal.crm_contacts c
                                  where c.organization_id = o.id and lower(c.email) = any(emails))
                      or exists (select 1 from portal.people pe
                                  where pe.organization_id = o.id and lower(pe.email) = any(emails))
                    then 'same_email' end,
               case when nm <> '' and portal.norm_org_name(o.name) = nm then 'same_name' end,
               case when exists (select 1 from portal.crm_contacts c
                                  where c.organization_id = o.id and split_part(c.email, '@', 2) = any(domains))
                    then 'same_domain' end
             ], null) as reasons
        from portal.organizations o
       where excl is null or o.id <> excl
    ) m
   where cardinality(m.reasons) > 0;
  return result;
end;
$$;

create function portal.crm_merge_organizations(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  keep_id uuid := (p ->> 'keepId')::uuid;
  merge_id uuid := (p ->> 'mergeId')::uuid;
  gone portal.organizations;
begin
  perform portal.require_owner(admin_id);
  if keep_id = merge_id then perform portal.err('same_organization'); end if;
  perform 1 from portal.organizations where id in (keep_id, merge_id) order by id for update;
  select * into gone from portal.organizations where id = merge_id;
  if not found or not exists (select 1 from portal.organizations where id = keep_id) then
    perform portal.err('not_found');
  end if;
  if exists (select 1 from portal.people where organization_id = merge_id)
     or exists (select 1 from portal.projects where organization_id = merge_id) then
    perform portal.err('has_portal_access');
  end if;

  -- The merged record's history is moved, not lost. Only this transaction may change the audit tables.
  perform set_config('portal.allow_purge', 'on', true);
  update portal.crm_contacts set organization_id = keep_id, is_main = false where organization_id = merge_id;
  if not exists (select 1 from portal.crm_contacts where organization_id = keep_id and is_main) then
    update portal.crm_contacts set is_main = true
     where id = (select id from portal.crm_contacts where organization_id = keep_id order by created_at limit 1);
  end if;
  update portal.crm_deals set organization_id = keep_id where organization_id = merge_id;
  update portal.crm_timeline set organization_id = keep_id where organization_id = merge_id;
  update portal.crm_tasks set organization_id = keep_id where organization_id = merge_id;
  update portal.crm_bookings set organization_id = keep_id where organization_id = merge_id;
  update portal.private_notes set organization_id = keep_id where organization_id = merge_id;
  update portal.team_messages set organization_id = keep_id where organization_id = merge_id;
  update portal.documents set organization_id = keep_id where organization_id = merge_id;
  update portal.activity_log set organization_id = keep_id where organization_id = merge_id;
  delete from portal.organizations where id = merge_id;
  perform set_config('portal.allow_purge', 'off', true);

  perform portal.log_activity(keep_id, admin_id, 'organization_merged', 'organization', keep_id,
    jsonb_build_object('mergedName', gone.name));
  insert into portal.crm_timeline (organization_id, kind, title, body, actor_admin_id)
  values (keep_id, 'note', 'Merged in: ' || gone.name, null, admin_id);
  return jsonb_build_object('ok', true, 'organizationId', keep_id);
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
