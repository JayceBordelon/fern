-- Failure reports older than 180 days are deleted every day, not only when someone uploads.

create extension if not exists pg_cron with schema pg_catalog;

-- The upload path still calls this. It now repeats the batch until nothing old is left, so a
-- backlog of more than 1000 rows cannot outlast a day.
create or replace function fern.purge_old_failures() returns void
language plpgsql security definer set search_path = ''
as $$
begin
  loop
    delete from fern.failures where ctid in (
      select ctid from fern.failures
      where occurred_at < now() - interval '180 days'
      order by occurred_at
      limit 1000
      for update skip locked
    );
    exit when not found;
  end loop;
end
$$;

-- A named job is replaced, never duplicated, so applying this again keeps exactly one.
-- It runs as postgres, which owns the function.
select cron.schedule('fern-purge-old-failures', '17 3 * * *', 'select fern.purge_old_failures()');
