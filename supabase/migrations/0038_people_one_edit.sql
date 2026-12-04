-- People: one edit on either tab, and every sales contact has an email.
--
-- A sales contact and a portal person are the same human when their emails
-- match within a record. Editing either side now keeps both in step:
-- - crm_update_contact also renames the matching portal person. It refuses
--   to change the email of someone who can sign in (portal_email): their
--   sign-in email changes only by removing access and adding them again.
-- - crm_edit_portal_person (new) edits a portal person from the Client
--   portal tab: their portal name, and the matching sales contact (name,
--   role, phone, main contact), which is created if there is none yet.
-- Email is required on new and edited sales contacts (enforced in the API
-- contract); existing contacts without one keep working until edited.

create or replace function portal.crm_update_contact(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  person_id uuid := (p ->> 'contactId')::uuid;
  new_email text := nullif(lower(trim(p ->> 'email')), '');
  old_email text;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  select email into old_email from portal.crm_contacts where id = person_id and organization_id = org_id;
  if not found then perform portal.err('not_found'); end if;
  if old_email is not null and new_email is distinct from old_email and exists (
    select 1 from portal.people x where x.organization_id = org_id and x.active and lower(x.email) = old_email
  ) then
    perform portal.err('portal_email');
  end if;
  -- isMain left out keeps the person's current setting.
  if (p ->> 'isMain')::boolean is true then
    update portal.crm_contacts set is_main = false where organization_id = org_id and is_main and id <> person_id;
  end if;
  update portal.crm_contacts
     set name = trim(p ->> 'name'), email = new_email,
         title = nullif(trim(p ->> 'title'), ''), phone = nullif(trim(p ->> 'phone'), ''),
         is_main = coalesce((p ->> 'isMain')::boolean, is_main)
   where id = person_id and organization_id = org_id;
  if new_email is not null then
    update portal.people set display_name = trim(p ->> 'name')
     where organization_id = org_id and lower(email) = new_email;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function portal.crm_edit_portal_person(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  person portal.people;
  contact_id uuid;
  main boolean := (p ->> 'isMain')::boolean;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  select * into person from portal.people where id = (p ->> 'personId')::uuid and organization_id = org_id;
  if not found then perform portal.err('not_found'); end if;
  update portal.people set display_name = trim(p ->> 'name') where id = person.id;
  select id into contact_id from portal.crm_contacts
   where organization_id = org_id and lower(email) = lower(person.email)
   order by created_at limit 1;
  if main is true then
    update portal.crm_contacts set is_main = false
     where organization_id = org_id and is_main and id is distinct from contact_id;
  end if;
  if contact_id is null then
    insert into portal.crm_contacts (organization_id, name, email, title, phone, is_main)
    values (org_id, trim(p ->> 'name'), lower(person.email), nullif(trim(p ->> 'title'), ''),
            nullif(trim(p ->> 'phone'), ''), coalesce(main, false));
  else
    update portal.crm_contacts
       set name = trim(p ->> 'name'), title = nullif(trim(p ->> 'title'), ''),
           phone = nullif(trim(p ->> 'phone'), ''), is_main = coalesce(main, is_main)
     where id = contact_id;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;
