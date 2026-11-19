-- Documenso webhook events (signature counts for the admin console).
--
-- Documenso POSTs one JSON event per action to the portal's webhook. The API
-- checks the shared secret header, then keeps one row per event here. Only the
-- fields needed to count are stored: no signer names, emails or document
-- contents. dedupe_key is a SHA-256 of the raw request body, so a redelivered
-- event (Documenso retries) is stored once.

create table portal.documenso_events (
  id uuid primary key default gen_random_uuid(),
  dedupe_key text not null unique check (length(dedupe_key) = 64),
  event_type text not null check (length(event_type) <= 80),
  document_id text not null check (length(document_id) <= 80),
  recipient_id text check (length(recipient_id) <= 80),
  occurred_at timestamptz not null,
  received_at timestamptz not null default now()
);
create index documenso_events_type_time on portal.documenso_events (event_type, occurred_at);

alter table portal.documenso_events enable row level security;

-- Store one event. Returns whether it was new (false = already had it).
create function portal.documenso_event_record(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_rows integer;
begin
  insert into portal.documenso_events (dedupe_key, event_type, document_id, recipient_id, occurred_at)
  values (
    p ->> 'dedupeKey',
    p ->> 'eventType',
    p ->> 'documentId',
    nullif(p ->> 'recipientId', ''),
    (p ->> 'occurredAt')::timestamptz
  )
  on conflict (dedupe_key) do nothing;
  get diagnostics v_rows = row_count;
  return jsonb_build_object('stored', v_rows = 1);
end;
$$;

-- Counts for the admin console. "Signed" = documents completed (every signer
-- done), counted once per document. Months are US Eastern, as elsewhere.
create function portal.documenso_counts(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with b as (
    select portal.month_start(portal.p_now(p), 0) as m0,
           portal.month_start(portal.p_now(p), 1) as m1
  ),
  completed as (
    select distinct e.document_id, e.occurred_at
    from portal.documenso_events e
    where e.event_type = 'DOCUMENT_COMPLETED'
  )
  select jsonb_build_object(
    'monthStart', b.m0,
    'thisMonth', (select count(*) from completed c where c.occurred_at >= b.m0),
    'lastMonth', (select count(*) from completed c where c.occurred_at >= b.m1 and c.occurred_at < b.m0),
    'allTime', (select count(*) from completed),
    'recipientsSignedThisMonth', (select count(*) from portal.documenso_events e
        where e.event_type = 'RECIPIENT_SIGNED' and e.occurred_at >= b.m0)
  )
  from b;
$$;

-- Only the service role may run these (same rule as every other portal function).
-- Roles anon/authenticated exist only on Supabase, so they are revoked only there.
do $$
begin
  revoke all on function portal.documenso_event_record(jsonb) from public;
  revoke all on function portal.documenso_counts(jsonb) from public;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function portal.documenso_event_record(jsonb) from anon, authenticated;
    revoke all on function portal.documenso_counts(jsonb) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function portal.documenso_event_record(jsonb) to service_role;
    grant execute on function portal.documenso_counts(jsonb) to service_role;
  end if;
end
$$;
