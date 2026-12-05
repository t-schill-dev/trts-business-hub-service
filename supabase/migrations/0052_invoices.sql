-- Invoices (Phase 6a). DRAFT until the owner approves; do not apply before then.
-- One table, plus the functions the Finance > Invoices list, the client page and the client's read-only
-- view use. Replaces nothing; no existing row changes.
--  - Amounts are whole cents with a currency code, US or Canadian dollars (owner, 5 December 2026).
--    Nothing is converted. A currency is added later with one line in invoices_currency_check.
--  - Status draft, sent, paid. A client sees only sent and paid invoices of their own organization.
--  - A draft can be removed; a sent or paid invoice cannot (it is a money record).
--  - The follow-up date marks a sent invoice overdue on that day (US Eastern); it never emails the client.
--  - Writing is logged (invoice_added, invoice_changed, invoice_status, invoice_removed).

create table portal.invoices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations (id),
  project_id uuid not null,
  deliverable_id uuid references portal.deliverables (id),
  label text not null check (length(btrim(label)) between 1 and 120),
  amount_cents bigint not null check (amount_cents > 0 and amount_cents <= 100000000000),
  currency text not null default 'USD',
  status text not null default 'draft' check (status in ('draft', 'sent', 'paid')),
  sent_on date,
  follow_up_on date,
  paid_on date,
  link text check (link is null or (link ~ '^https://' and length(link) <= 2000)),
  document_id uuid references portal.documents (id),
  created_by_admin uuid not null references portal.admins (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint invoices_currency_check check (currency in ('USD', 'CAD')),
  constraint invoices_project_fk foreign key (project_id, organization_id) references portal.projects (id, organization_id),
  constraint invoices_sent_has_date check ((status = 'draft') = (sent_on is null)),
  constraint invoices_paid_has_date check ((status = 'paid') = (paid_on is not null))
);
create index invoices_org_idx on portal.invoices (organization_id, status);
create index invoices_follow_up_idx on portal.invoices (follow_up_on) where status = 'sent';
alter table portal.invoices enable row level security;

-- One invoice in the shape both screens read. File name only (the download goes through the files route).
create function portal.invoice_json(inv portal.invoices, today date) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', inv.id, 'organizationId', inv.organization_id, 'organizationName', o.name,
    'projectId', inv.project_id, 'projectName', pr.name,
    'deliverableId', inv.deliverable_id, 'deliverableTitle', d.title,
    'label', inv.label, 'amountCents', inv.amount_cents, 'currency', inv.currency, 'status', inv.status,
    'sentOn', inv.sent_on, 'followUpOn', inv.follow_up_on, 'paidOn', inv.paid_on, 'link', inv.link,
    'document', case when doc.id is null then null else jsonb_build_object('id', doc.id, 'name', doc.display_name) end,
    'overdue', (inv.status = 'sent' and inv.follow_up_on is not null and inv.follow_up_on <= today),
    'createdAt', inv.created_at)
  from portal.organizations o
  join portal.projects pr on pr.id = inv.project_id
  left join portal.deliverables d on d.id = inv.deliverable_id
  left join portal.documents doc on doc.id = inv.document_id and doc.status = 'ready'
  where o.id = inv.organization_id;
$$;

-- Staff list: every client's invoices, or one client's. Overdue first, then Sent, Draft, Paid.
create function portal.admin_list_invoices(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  today date := (portal.p_now(p) at time zone 'America/New_York')::date;
  org uuid := nullif(p ->> 'organizationId', '')::uuid;
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('invoices', coalesce((
    select jsonb_agg(portal.invoice_json(i, today)
             order by (i.status = 'sent' and i.follow_up_on is not null and i.follow_up_on <= today) desc,
                      case i.status when 'sent' then 1 when 'draft' then 2 else 3 end,
                      i.follow_up_on nulls last, i.created_at desc, i.id)
      from portal.invoices i
     where org is null or i.organization_id = org), '[]'::jsonb));
end;
$$;

-- A document for an invoice must be this client's, ready, and in the Invoices group.
create function portal.invoice_document_ok(doc uuid, org uuid) returns boolean
language sql
stable
set search_path = ''
as $$
  select doc is null or exists (
    select 1 from portal.documents d
     where d.id = doc and d.organization_id = org and d.status = 'ready' and d.purpose = 'invoice');
$$;

create function portal.admin_add_invoice(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  pr portal.projects;
  inv portal.invoices;
  deliv uuid := nullif(p ->> 'deliverableId', '')::uuid;
  doc uuid := nullif(p ->> 'documentId', '')::uuid;
  lbl text := btrim(coalesce(p ->> 'label', ''));
  cents bigint := (p ->> 'amountCents')::bigint;
  cur text := coalesce(nullif(p ->> 'currency', ''), 'USD');
  today date := (portal.p_now(p) at time zone 'America/New_York')::date;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  if lbl = '' or length(lbl) > 120 or cents is null or cents <= 0 or cents > 100000000000 then perform portal.err('invalid_input'); end if;
  if cur not in ('USD', 'CAD') then perform portal.err('invalid_input'); end if;
  if deliv is not null and not exists (select 1 from portal.deliverables where id = deliv and project_id = pr.id) then
    perform portal.err('not_found');
  end if;
  if not portal.invoice_document_ok(doc, pr.organization_id) then perform portal.err('not_found'); end if;
  insert into portal.invoices (organization_id, project_id, deliverable_id, label, amount_cents, currency,
                               follow_up_on, link, document_id, created_by_admin, created_at, updated_at)
  values (pr.organization_id, pr.id, deliv, lbl, cents, cur, nullif(p ->> 'followUpOn', '')::date,
          nullif(p ->> 'link', ''), doc, admin_id, portal.p_now(p), portal.p_now(p))
  returning * into inv;
  perform portal.log_activity(pr.organization_id, admin_id, 'invoice_added', 'invoice', inv.id,
    jsonb_build_object('label', inv.label, 'amountCents', inv.amount_cents, 'currency', inv.currency));
  return portal.invoice_json(inv, today);
end;
$$;

-- Change what the invoice says. A sent or paid invoice keeps its amount and currency (change the label,
-- link, file and follow-up date only): a different amount is a new invoice.
create function portal.admin_update_invoice(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  inv portal.invoices;
  today date := (portal.p_now(p) at time zone 'America/New_York')::date;
  lbl text := btrim(coalesce(p ->> 'label', ''));
  cents bigint := (p ->> 'amountCents')::bigint;
  cur text := coalesce(nullif(p ->> 'currency', ''), 'USD');
  deliv uuid := nullif(p ->> 'deliverableId', '')::uuid;
  doc uuid := nullif(p ->> 'documentId', '')::uuid;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into inv from portal.invoices where id = (p ->> 'invoiceId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if lbl = '' or length(lbl) > 120 or cents is null or cents <= 0 or cents > 100000000000 or cur not in ('USD', 'CAD') then
    perform portal.err('invalid_input');
  end if;
  if inv.status <> 'draft' and (cents <> inv.amount_cents or cur <> inv.currency) then perform portal.err('invoice_locked'); end if;
  if deliv is not null and not exists (select 1 from portal.deliverables where id = deliv and project_id = inv.project_id) then
    perform portal.err('not_found');
  end if;
  if not portal.invoice_document_ok(doc, inv.organization_id) then perform portal.err('not_found'); end if;
  update portal.invoices
     set label = lbl, amount_cents = cents, currency = cur, deliverable_id = deliv, document_id = doc,
         link = nullif(p ->> 'link', ''), follow_up_on = nullif(p ->> 'followUpOn', '')::date, updated_at = portal.p_now(p)
   where id = inv.id returning * into inv;
  perform portal.log_activity(inv.organization_id, admin_id, 'invoice_changed', 'invoice', inv.id,
    jsonb_build_object('label', inv.label, 'amountCents', inv.amount_cents, 'currency', inv.currency));
  return portal.invoice_json(inv, today);
end;
$$;

-- draft -> sent (needs a link or a file, so the client has something to open), sent -> paid, paid -> sent.
create function portal.admin_set_invoice_status(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  inv portal.invoices;
  target text := p ->> 'status';
  today date := (portal.p_now(p) at time zone 'America/New_York')::date;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into inv from portal.invoices where id = (p ->> 'invoiceId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if target not in ('sent', 'paid') then perform portal.err('invalid_input'); end if;
  if target = 'sent' and inv.status = 'sent' then return portal.invoice_json(inv, today); end if;
  if target = 'paid' and inv.status = 'paid' then return portal.invoice_json(inv, today); end if;
  if target = 'paid' and inv.status <> 'sent' then perform portal.err('wrong_phase'); end if;
  if target = 'sent' and inv.status = 'draft' and inv.link is null and inv.document_id is null then
    perform portal.err('invoice_needs_link');
  end if;
  update portal.invoices
     set status = target,
         sent_on = case when target = 'sent' then coalesce(inv.sent_on, today) else inv.sent_on end,
         paid_on = case when target = 'paid' then today else null end,
         updated_at = portal.p_now(p)
   where id = inv.id returning * into inv;
  perform portal.log_activity(inv.organization_id, admin_id, 'invoice_status', 'invoice', inv.id,
    jsonb_build_object('label', inv.label, 'status', inv.status));
  return portal.invoice_json(inv, today);
end;
$$;

create function portal.admin_remove_invoice(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  inv portal.invoices;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into inv from portal.invoices where id = (p ->> 'invoiceId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if inv.status <> 'draft' then perform portal.err('invoice_locked'); end if;
  delete from portal.invoices where id = inv.id;
  perform portal.log_activity(inv.organization_id, admin_id, 'invoice_removed', 'invoice', inv.id,
    jsonb_build_object('label', inv.label));
  return jsonb_build_object('ok', true);
end;
$$;

-- The client's own organization, sent and paid invoices only, newest first.
create function portal.client_list_invoices(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  org uuid;
  today date := (portal.p_now(p) at time zone 'America/New_York')::date;
begin
  select organization_id into org from portal.people where id = person and active;
  if org is null then perform portal.err('forbidden'); end if;
  return jsonb_build_object('invoices', coalesce((
    select jsonb_agg(portal.invoice_json(i, today) - 'organizationId' - 'organizationName' - 'projectId' - 'followUpOn' - 'overdue'
             order by coalesce(i.sent_on, i.created_at::date) desc, i.created_at desc, i.id)
      from portal.invoices i
     where i.organization_id = org and i.status in ('sent', 'paid')), '[]'::jsonb));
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
