-- Sign-in: count wrong codes per account (0075). DRAFT, NOT APPLIED: the owner approves it first (decision card).
-- The API refuses a sign-in code after 5 wrong tries since the last code was requested, whatever address the tries
-- come from; a new code request starts a fresh count (the 10 a day cap still applies). This only adds one event name
-- to the sign-in log. No data changes, no new table. Safe to apply more than once.

alter table portal.sign_in_log drop constraint if exists sign_in_log_event_check;
alter table portal.sign_in_log add constraint sign_in_log_event_check check (event in
  ('code_requested', 'code_refused_cap', 'signed_in', 'signed_out', 'signed_out_idle', 'code_failed'));
