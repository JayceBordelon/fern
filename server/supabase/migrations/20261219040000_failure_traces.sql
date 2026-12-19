-- The previous notice covered individual evaluations only.
create or replace function fern.consented(purpose text) returns boolean
language sql stable set search_path = ''
as $$
  select exists (select 1 from fern.consents c
    where c.user_id = auth.uid() and c.purpose = consented.purpose and c.revoked_at is null
      and (c.purpose <> 'traces' or c.notice_version >= 3))
$$;

create table fern.failures (
  user_id uuid not null default auth.uid(),
  evaluation_id uuid not null,
  harness_version fern.ident,
  steps jsonb not null,
  step_count integer generated always as (jsonb_array_length(steps)) stored,
  retry_count integer not null,
  created_at timestamptz not null default now(),
  primary key (user_id, evaluation_id),
  foreign key (user_id, evaluation_id) references fern.evaluations (user_id, id) on delete cascade
);

create index failures_created_at on fern.failures (created_at);
alter table fern.failures enable row level security;
create policy own on fern.failures for select to authenticated using (user_id = auth.uid() and fern.consented('traces'));
create policy traces_consented on fern.failures for insert to authenticated with check (user_id = auth.uid() and fern.consented('traces'));
create policy traces_consented_update on fern.failures for update to authenticated
  using (user_id = auth.uid() and fern.consented('traces')) with check (user_id = auth.uid() and fern.consented('traces'));
grant select, insert (evaluation_id, harness_version, steps), update (harness_version, steps) on fern.failures to authenticated;

create function fern.check_failure() returns trigger
language plpgsql set search_path = ''
as $$
declare
  verdict text;
  step jsonb;
  i integer;
  last_ms integer := 0;
  failed_tool text;
begin
  -- Lock the parent against a concurrent correction to pass.
  select e.verdict into verdict from fern.evaluations e
    where e.user_id = new.user_id and e.id = new.evaluation_id for share;
  if verdict = 'pass' then
    raise exception 'a pass cannot have a trace' using errcode = '23514';
  end if;

  -- jsonb adds spaces between elements. Step identifiers cannot contain commas.
  if jsonb_typeof(new.steps) <> 'array' or octet_length(replace(new.steps::text, ', ', ',')) > 4096 then
    raise exception 'expected at most 4096 bytes of steps' using errcode = '23514';
  end if;
  new.retry_count := 0;
  for step in select value from jsonb_array_elements(new.steps) loop
    if jsonb_typeof(step) <> 'array' or jsonb_array_length(step) <> 7
      or step->>1 is null or step->>1 not in ('session', 'usage', 'tool', 'compaction', 'clear', 'agent_start', 'agent_end')
      or (step->>2 is not null and (step->>1 <> 'tool' or jsonb_typeof(step->2) <> 'string' or step->>2 !~ '^[A-Za-z][A-Za-z0-9_-]{0,63}$'))
      or step->>3 not in ('ok', 'failed', 'cancelled')
      or (step->>4 is not null and (step->>3 is distinct from 'failed' or step->>4 not in
        ('permission_denied', 'missing_dependency', 'invalid_arguments', 'test_failed', 'rate_limited', 'context_exhausted', 'timeout', 'provider_error', 'unknown'))) then
      raise exception 'invalid failure step' using errcode = '23514';
    end if;
    foreach i in array array[0, 5, 6] loop
      if (step->i)::text !~ '^[0-9]+$' or step->i > '2147483647'::jsonb then
        raise exception 'invalid time or token count' using errcode = '23514';
      end if;
    end loop;
    if (step->>0)::integer < last_ms then
      raise exception 'steps must be chronological' using errcode = '23514';
    end if;
    last_ms := (step->>0)::integer;
    if step->>1 = 'tool' then
      if step->>2 = failed_tool then
        new.retry_count := new.retry_count + 1;
      end if;
      failed_tool := case when step->>3 = 'failed' then step->>2 end;
    end if;
  end loop;
  return new;
end
$$;

create function fern.clean_failures() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_table_name = 'evaluations' then
    delete from fern.failures where user_id = new.user_id and evaluation_id = new.id;
  else
    delete from fern.failures where created_at < now() - interval '180 days';
  end if;
  return null;
end
$$;

revoke execute on function fern.check_failure(), fern.clean_failures() from public;
create trigger check_failure before insert or update on fern.failures for each row execute function fern.check_failure();
create trigger clear_failure after update of verdict on fern.evaluations
  for each row when (old.verdict = 'fail' and new.verdict = 'pass') execute function fern.clean_failures();
create trigger purge_failures after insert or update on fern.failures for each statement execute function fern.clean_failures();

create or replace function fern.upsert_evaluations(rows jsonb) returns integer
language plpgsql set search_path = ''
as $$
declare
  written integer;
begin
  if not fern.consented('traces') then
    raise exception 'traces consent is not active' using errcode = 'FR403';
  end if;
  insert into fern.evaluations (id, occurred_at, category, harness, model, effort, cost_usd, verdict, failure)
    select id, occurred_at, category, harness, model, effort, cost_usd, verdict, failure
    from jsonb_populate_recordset(null::fern.evaluations, rows)
    on conflict (user_id, id) do update set
      occurred_at = excluded.occurred_at, category = excluded.category, harness = excluded.harness, model = excluded.model, effort = excluded.effort,
      cost_usd = excluded.cost_usd, verdict = excluded.verdict, failure = excluded.failure;
  get diagnostics written = row_count;
  insert into fern.failures (evaluation_id, harness_version, steps)
    select id, failure_trace->>'harness_version', coalesce(failure_trace->'steps', '[]'::jsonb)
    from jsonb_to_recordset(rows) as r(id uuid, verdict text, failure_trace jsonb)
    where verdict = 'fail'
    on conflict (user_id, evaluation_id) do update set
      harness_version = excluded.harness_version, steps = excluded.steps;
  return written;
end
$$;

create or replace function fern.export_evaluations() returns jsonb
language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg((to_jsonb(e) - 'user_id') ||
    case when f.evaluation_id is null then '{}'::jsonb else
      jsonb_build_object('failure_trace', jsonb_build_object('harness_version', f.harness_version, 'steps', f.steps))
    end order by e.occurred_at, e.id), '[]'::jsonb)
  from fern.evaluations e left join fern.failures f on f.user_id = e.user_id and f.evaluation_id = e.id
  where e.user_id = auth.uid()
$$;

-- The views run as the analyst. Only the view schema grants name lookup.
create role fern_analyst nologin;
create schema fern_analytics;
grant usage on schema fern_analytics to fern_analyst;
grant select on fern.evaluations, fern.failures to fern_analyst;

create function fern.can_analyze(owner_id uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from fern.consents
    where user_id = owner_id and purpose = 'traces' and notice_version >= 3 and revoked_at is null)
$$;

revoke execute on function fern.can_analyze(uuid) from public;
grant execute on function fern.can_analyze(uuid) to fern_analyst;
create policy analyst_read on fern.evaluations for select to fern_analyst using (fern.can_analyze(user_id));
create policy analyst_read on fern.failures for select to fern_analyst using (fern.can_analyze(user_id));

create view fern_analytics.model_failures with (security_invoker = true) as
  select category, harness, model, count(*) as n, count(*) filter (where verdict = 'fail') as fails,
    avg((verdict = 'fail')::integer) as fail_rate, avg(cost_usd) as avg_cost_usd,
    count(distinct user_id) as users, max(occurred_at) as last_at
  from fern.evaluations
  where occurred_at between now() - interval '90 days' and now()
  group by category, harness, model;

create view fern_analytics.failure_modes with (security_invoker = true) as
  select e.model, e.category, e.failure, codes.error_code, count(*) as count, min(f.evaluation_id::text)::uuid as example_id
  from fern.failures f join fern.evaluations e on e.user_id = f.user_id and e.id = f.evaluation_id
  left join lateral (
    select distinct step->>4 as error_code from jsonb_array_elements(f.steps) step where step->>4 is not null
  ) codes on true
  group by e.model, e.category, e.failure, codes.error_code;

create view fern_analytics.failure_patterns with (security_invoker = true) as
  with sequences as (
    select e.model, f.evaluation_id,
      (select jsonb_agg(jsonb_build_array(step->1, step->2) order by pos)
        from jsonb_array_elements(f.steps) with ordinality as s(step, pos)) as pattern
    from fern.failures f join fern.evaluations e on e.user_id = f.user_id and e.id = f.evaluation_id
    where f.step_count > 0
  ), ranked as (
    select model, pattern, count(*) as count, min(evaluation_id::text)::uuid as example_id,
      row_number() over (partition by model order by count(*) desc, pattern) as rank
    from sequences group by model, pattern having count(*) > 1
  )
  select model, pattern, count, example_id from ranked where rank <= 10;

grant select on fern_analytics.model_failures, fern_analytics.failure_modes, fern_analytics.failure_patterns to fern_analyst;
