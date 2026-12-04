-- The main contact is chosen, never assumed.
--
-- Before: the first person added became the main contact, removing the main
-- contact promoted the earliest remaining person, and the Contacts list fell
-- back to the first person (or the first portal person) when none was main.
-- Now the owner ticks "Main contact" on a person; at most one per record.
-- Adding or editing a person with isMain true clears it from the others;
-- removing the main contact leaves the record without one; the list shows a
-- main contact only when one was chosen. Records keep the main contact they
-- have today. Leads created from a booking or the website form still start
-- with the person who reached out as main (that person is known).

create or replace function portal.crm_add_contact(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  main boolean := coalesce((p ->> 'isMain')::boolean, false);
  new_id uuid;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  if not exists (select 1 from portal.organizations where id = org_id) then perform portal.err('not_found'); end if;
  if main then update portal.crm_contacts set is_main = false where organization_id = org_id and is_main; end if;
  insert into portal.crm_contacts (organization_id, name, email, title, phone, is_main)
  values (org_id, trim(p ->> 'name'), nullif(lower(trim(p ->> 'email')), ''), nullif(trim(p ->> 'title'), ''),
          nullif(trim(p ->> 'phone'), ''), main)
  returning id into new_id;
  return jsonb_build_object('id', new_id);
end;
$$;

create or replace function portal.crm_update_contact(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  person_id uuid := (p ->> 'contactId')::uuid;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  if not exists (select 1 from portal.crm_contacts where id = person_id and organization_id = org_id) then
    perform portal.err('not_found');
  end if;
  -- isMain left out keeps the person's current setting.
  if (p ->> 'isMain')::boolean is true then
    update portal.crm_contacts set is_main = false where organization_id = org_id and is_main and id <> person_id;
  end if;
  update portal.crm_contacts
     set name = trim(p ->> 'name'), email = nullif(lower(trim(p ->> 'email')), ''),
         title = nullif(trim(p ->> 'title'), ''), phone = nullif(trim(p ->> 'phone'), ''),
         is_main = coalesce((p ->> 'isMain')::boolean, is_main)
   where id = person_id and organization_id = org_id;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function portal.crm_remove_contact(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  delete from portal.crm_contacts
   where id = (p ->> 'contactId')::uuid and organization_id = (p ->> 'organizationId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  -- No one is promoted: the owner chooses the next main contact.
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function portal.crm_list_contacts(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'organizationId', o.id, 'name', o.name, 'lifecycle', o.lifecycle, 'tags', to_jsonb(o.tags),
    'source', o.source, 'origin', o.origin, 'contactName', c.name,
    'stage', d.stage, 'followUpOn', d.follow_up_on,
    'active', o.active,
    'emails', coalesce((
      select jsonb_agg(distinct e.email order by e.email) from (
        select x.email from portal.people x where x.organization_id = o.id
        union
        select y.email from portal.crm_contacts y where y.organization_id = o.id and y.email is not null
      ) e), '[]'::jsonb),
    'lastActivityAt', greatest(o.updated_at,
      (select max(t.created_at) from portal.crm_timeline t where t.organization_id = o.id),
      (select max(a.created_at) from portal.activity_log a where a.organization_id = o.id)))
    order by o.name), '[]'::jsonb)
  from portal.organizations o
  left join lateral (
    select x.name from portal.crm_contacts x where x.organization_id = o.id and x.is_main
    limit 1
  ) c on true
  left join lateral (
    select coalesce(nullif(x.display_name, ''), x.email) as name from portal.people x
     where x.organization_id = o.id and x.active
     order by x.created_at limit 1
  ) pp on true
  left join lateral (
    select y.stage, y.follow_up_on from portal.crm_deals y where y.organization_id = o.id
    order by (y.stage = 'lost'), y.created_at desc limit 1
  ) d on true;
$$;
