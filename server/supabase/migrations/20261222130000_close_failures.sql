-- Sharing failure reports is left out of this release. Refuse new reports from every client
-- version, then delete the stored ones. The API answers 403 sharing_disabled, and every released
-- client drops its queue on that answer.
--
-- To open it again, a later migration alters share_insert back to a real condition. The old
-- one is in 20261219060000_preferences_and_failures.sql.

-- Altering the policy locks the table, so an insert already under way ends before the delete.
alter policy share_insert on fern.failures with check (false);
truncate fern.failures;

-- A report dated in the future would outlive its 180 days. Five minutes allow for clock drift.
alter table fern.failures add constraint failures_not_in_future
  check (occurred_at <= now() + interval '5 minutes');
