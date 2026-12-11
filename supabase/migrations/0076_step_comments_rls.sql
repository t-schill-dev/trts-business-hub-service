-- step_comments had row-level security switched off (0008 never enabled it; UAT had it turned on by hand).
-- Every other portal table has RLS on with no policies (default deny; only the service role gets in).
-- Found on the first production setup, 11 December 2026. Safe to run where RLS is already on.
alter table portal.step_comments enable row level security;
