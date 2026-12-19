begin;
select plan(93);

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-00000000000a', 'a@example.com'),
  ('00000000-0000-4000-8000-00000000000b', 'b@example.com');
select tables_are('fern', array['consents', 'memories', 'evaluations', 'failures'], 'only the four hosted tables remain');
select columns_are('fern', 'memories', array['user_id', 'id', 'name', 'kind', 'instruction', 'revision', 'updated_at', 'deleted_at']);
select columns_are('fern', 'evaluations', array['user_id', 'id', 'occurred_at', 'category', 'harness', 'model', 'effort', 'cost_usd', 'verdict', 'failure']);
select columns_are('fern', 'failures', array['user_id', 'evaluation_id', 'harness_version', 'steps', 'step_count', 'retry_count', 'created_at']);
select ok(to_regprocedure('fern.ingest(uuid,jsonb,jsonb)') is null and to_regprocedure('fern.ensure_event_partitions(date,date)') is null, 'no ingest or partition helper remains');

insert into fern.memories (user_id, id, name, kind, instruction, deleted_at) values
  ('00000000-0000-4000-8000-00000000000a', gen_random_uuid(), 'old.md', 'lesson', '-', now() - interval '31 days'),
  ('00000000-0000-4000-8000-00000000000a', gen_random_uuid(), 'recent.md', 'lesson', '-', now() - interval '30 days');

create function pg_temp.act_as(who uuid) returns void language sql as $$
  select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated')::text, true)
$$;

create temp table fixture as select
  jsonb_build_array(jsonb_build_object('id', '50000000-0000-4000-8000-000000000001', 'occurred_at', now(), 'category', 'implement', 'harness', 'codex', 'model', 'gpt-5', 'cost_usd', 0.5, 'verdict', 'pass')) as evaluations;
create temp table failed as
  select jsonb_build_array((evaluations->0) || '{
    "verdict":"fail", "failure":"incomplete", "failure_trace":{"harness_version":"0.178.0","steps":[
      [0,"tool","Read","failed","timeout",0,0], [5,"usage",null,null,null,20,5],
      [9,"tool","Read","failed","timeout",0,0], [10,"tool","Read","ok",null,0,0]
    ]}}'::jsonb) as batch from fixture;
grant select on fixture, failed to authenticated;

-- Consent gates evaluations.
select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
select throws_ok($$insert into fern.evaluations (id, occurred_at, category, harness, model, verdict) values (gen_random_uuid(), now(), 'review', 'codex', 'gpt-5', 'pass')$$, '42501', null, 'no evaluation without traces consent');
select throws_ok($$select fern.upsert_evaluations(evaluations) from fixture$$, 'FR403', null, 'no upsert without traces consent');
select throws_ok($$insert into fern.failures (evaluation_id, steps) values (gen_random_uuid(), '[]')$$, '42501', null, 'no trace without consent');
select lives_ok($$select fern.grant_consent('traces', 2)$$, 'the previous notice is recorded');
select lives_ok($$select fern.grant_consent('traces', 2)$$, 'granting the same notice again is a no-op');
select throws_ok($$select fern.upsert_evaluations(batch) from failed$$, 'FR403', null, 'the old notice cannot authorize traces');
select is((select count(*)::int from fern.consents), 1, 'one consent row for one notice');
reset role;
update fern.consents set granted_at = granted_at - interval '1 day';
select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
select lives_ok($$select fern.grant_consent('traces', 3)$$, 'a new notice replaces the old grant');
select is((select count(*)::int from fern.consents where revoked_at is null), 1, 'only one grant stays active');
select throws_ok($$insert into fern.consents (purpose, notice_version) values ('traces', 3)$$, '23505', null, 'never two active grants for one purpose');

select throws_ok($$insert into fern.evaluations (user_id, id, occurred_at, category, harness, model, verdict)
  values (auth.uid(), gen_random_uuid(), now(), 'review', 'codex', 'gpt-5', 'pass')$$, '42501', null, 'the caller cannot supply user_id');

-- Live names are unique per user. Only the write path purges old tombstones.
select throws_ok($$insert into fern.memories (id, name, kind, instruction) values (gen_random_uuid(), 'review.md', 'lesson', 'Keep diffs small.')$$, '42501', null, 'no memory without memory consent');
select fern.grant_consent('memory', 1);
select is((select count(*)::int from fern.memories), 2, 'reads leave tombstones alone');
insert into fern.memories (id, name, kind, instruction) values (gen_random_uuid(), 'review.md', 'lesson', 'Keep diffs small.');
select is((select name from fern.memories where deleted_at is not null), 'recent.md', 'writes purge tombstones older than 30 days');
select throws_ok($$insert into fern.memories (id, name, kind, instruction) values (gen_random_uuid(), 'review.md', 'lesson', 'Other')$$, '23505', null, 'duplicate live name refused');
select throws_ok($$update fern.memories set name = repeat('a', 201)$$, '23514', null, 'memory names are bounded');
select throws_ok($$update fern.memories set name = '../note.md'$$, '23514', null, 'names cannot be paths');
select throws_ok($$delete from fern.memories$$, '42501', null, 'no direct deletes');
create temp table first_revision as select revision from fern.memories where deleted_at is null;
update fern.memories set deleted_at = now() where deleted_at is null;
select ok((select revision from fern.memories where name = 'review.md') > (select revision from first_revision), 'an update bumps the revision');
select lives_ok($$insert into fern.memories (id, name, kind, instruction) values (gen_random_uuid(), 'review.md', 'preference', 'Keep diffs small.')$$, 'a deleted name can be reused');

-- A correction replaces the verdict and clears the failure.
insert into fern.evaluations (id, occurred_at, category, harness, model, verdict, failure)
  values ('50000000-0000-4000-8000-000000000001', now(), 'implement', 'codex', 'gpt-5', 'fail', 'incomplete');
select is(fern.upsert_evaluations((select evaluations from fixture)), 1, 'one evaluation corrected');
select ok((select verdict = 'pass' and failure is null from fern.evaluations), 'the correction updates in place');
select throws_ok($$update fern.evaluations set verdict = 'fail'$$, '23514', null, 'a failure needs a reason');
select throws_ok($$update fern.evaluations set failure = 'other'$$, '23514', null, 'a pass cannot have a reason');
select throws_ok($$update fern.evaluations set verdict = 'fail', failure = 'custom'$$, '23514', null, 'failure reasons are bounded');
select throws_ok($$update fern.evaluations set category = 'a path'$$, '23514', null, 'categories are identifiers');
select throws_ok($$update fern.evaluations set harness = 'unknown'$$, '23514', null, 'harnesses are bounded');
select throws_ok($$update fern.evaluations set cost_usd = -1$$, '23514', null, 'cost cannot be negative');
select throws_ok($$update fern.evaluations set id = gen_random_uuid()$$, '42501', null, 'the task id cannot be changed');
select throws_ok($$update fern.evaluations set user_id = gen_random_uuid()$$, '42501', null, 'the owner cannot be changed');

insert into fern.evaluations (id, occurred_at, category, harness, model, cost_usd, verdict, failure) values
  (gen_random_uuid(), now() - interval '2 days', 'implement', 'codex', 'gpt-5', 0.3, 'fail', 'too_slow'),
  (gen_random_uuid(), now() + interval '1 day', 'implement', 'codex', 'gpt-5', 1, 'pass', null),
  (gen_random_uuid(), now() - interval '91 days', 'implement', 'codex', 'gpt-5', 1, 'pass', null),
  (gen_random_uuid(), now(), 'review', 'codex', 'gpt-5', null, 'pass', null),
  (gen_random_uuid(), now(), 'review', 'codex', 'gpt-5-mini', 0.1, 'pass', null),
  (gen_random_uuid(), now(), 'review', 'antigravity', 'gpt-5', 0.2, 'pass', null);
select ok(exists(select 1 from fern.routing_profile(2147483647)), 'the largest accepted profile window does not overflow');
select is((select count(*)::int from fern.routing_profile()), 4, 'category, harness and model each split the profile');
select ok((select n = 2 and passes = 1 and pass_rate = 0.5 and avg_cost_usd = 0.4 and last_at = now()
  from fern.routing_profile() where category = 'implement'), 'the default profile covers the last 90 days');
select is((select n from fern.routing_profile(1) where category = 'implement'), 1::bigint, 'the profile honors the requested window');
select ok((select avg_cost_usd is null from fern.routing_profile() where category = 'review' and harness = 'codex' and model = 'gpt-5'), 'unknown cost stays null');

-- Another user sees and touches none of it.
select pg_temp.act_as('00000000-0000-4000-8000-00000000000b');
select is((select count(*)::int from fern.consents) + (select count(*)::int from fern.memories), 0, 'nothing of another user is visible');
select fern.grant_consent('traces', 3);
select fern.grant_consent('memory', 1);
select lives_ok($$insert into fern.memories (id, name, kind, instruction) values (gen_random_uuid(), 'review.md', 'lesson', 'Private')$$, 'another user can reuse the name');
select is((select count(*)::int from fern.evaluations), 0, 'evaluations stay with their owner');
select is((select count(*)::int from fern.routing_profile()), 0, 'profiles stay with their owner');
select is(fern.export_evaluations(), '[]'::jsonb, 'exports stay with their owner');
with changed as (update fern.evaluations set cost_usd = 0 returning id)
select is((select count(*)::int from changed), 0, 'another user cannot change evaluations');
select is(fern.upsert_evaluations((select evaluations from fixture)), 1, 'another user can reuse the task id');

-- Both accounts submit failures for the same task id.
select throws_ok($$insert into fern.failures (evaluation_id, steps) values (gen_random_uuid(), '[]')$$, '23503', null, 'a trace needs its own evaluation');
select throws_ok($$insert into fern.failures (evaluation_id, steps) select id, '[]' from fern.evaluations$$, '23514', null, 'no trace for a pass');
select throws_ok($$select fern.upsert_evaluations(jsonb_set(batch, '{0,failure_trace,steps}', '[[0,"tool","/private","ok",null,0,0]]')) from failed$$,
  '23514', null, 'paths cannot be tool names');
select is((select verdict from fern.evaluations), 'pass', 'trace errors roll back the evaluation');
select is(fern.upsert_evaluations((select batch from failed)), 1, 'the failed task and steps are written together');
select ok((select step_count = 4 and retry_count = 2 from fern.failures), 'a retry repeats a failed tool even with usage between calls');
select throws_ok($$update fern.failures set steps = (select jsonb_agg('[0,"tool","Read","failed","timeout",0,0]'::jsonb) from generate_series(1,100))$$,
  '23514', null, 'steps are capped at 4096 bytes');
select throws_ok($$update fern.failures set steps = '[[1,"tool","Read","ok","timeout",0,0]]'$$, '23514', null, 'an error needs a failed outcome');
select throws_ok($$update fern.failures set retry_count = 4$$, '42501', null, 'the caller cannot forge a retry count');
select throws_ok($$update fern.failures set created_at = now()$$, '42501', null, 'the caller cannot extend retention');
select is(fern.upsert_evaluations((select evaluations from fixture)), 1, 'a task can be corrected to pass');
select is((select count(*)::int from fern.failures), 0, 'the correction clears the trace');
select fern.upsert_evaluations(batch) from failed;
insert into fern.evaluations (id, occurred_at, category, harness, model, cost_usd, verdict)
  values (gen_random_uuid(), now(), 'implement', 'codex', 'gpt-5', 0.7, 'pass');

select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
select is((select count(*)::int from fern.failures), 0, 'another account cannot read the trace');
with changed as (update fern.failures set steps = '[]' returning evaluation_id)
select is((select count(*)::int from changed), 0, 'another account cannot change the trace');
select fern.upsert_evaluations(batch) from failed;
select fern.upsert_evaluations(jsonb_set(batch, '{0,failure_trace,steps,3,0}', '30')) from failed;
select is((select steps->3->>0 from fern.failures), '30', 'a correction updates the trace in place');
select throws_ok($$select * from fern_analytics.model_failures$$, '42501', null, 'authenticated users cannot read analytics');
select throws_ok($$select * from fern_analytics.failure_modes$$, '42501', null, 'failure modes are private');
select throws_ok($$select * from fern_analytics.failure_patterns$$, '42501', null, 'patterns are private');

reset role;
select ok((select not rolcanlogin and not rolbypassrls from pg_roles where rolname = 'fern_analyst'), 'the analyst has no login or RLS bypass');
select ok(has_table_privilege('fern_analyst', 'fern.evaluations', 'select') and has_table_privilege('fern_analyst', 'fern.failures', 'select')
  and not has_table_privilege('fern_analyst', 'fern.consents', 'select') and not has_table_privilege('fern_analyst', 'fern.memories', 'select')
  and not has_table_privilege('fern_analyst', 'auth.users', 'select'), 'only the two input tables have analyst grants');
select is((select count(*)::int from information_schema.columns where table_schema = 'fern_analytics' and column_name = 'user_id'), 0, 'no view exposes user ids');
grant fern_analyst to postgres;
grant usage on schema extensions to fern_analyst;
set local role fern_analyst;
select ok((select n = 4 and fails = 3 and fail_rate = 0.75 and avg_cost_usd = 0.5 and users = 2 and last_at = now()
  from fern_analytics.model_failures where category = 'implement'), 'the 90-day totals cover both accounts once per task');
select ok((select count = 2 and example_id = '50000000-0000-4000-8000-000000000001' from fern_analytics.failure_modes
  where failure = 'incomplete' and error_code = 'timeout'), 'a repeated code counts once per failed task');
select ok((select count = 2 and pattern = '[["tool","Read"],["usage",null],["tool","Read"],["tool","Read"]]'::jsonb
  from fern_analytics.failure_patterns where model = 'gpt-5'), 'timing differences do not split repeated patterns');
select throws_ok($$select * from fern.analysis_owners()$$, '42501', null, 'the analyst cannot enumerate opted-in identities');
select throws_ok($$select * from fern.evaluations$$, '42501', null, 'the analyst cannot look up raw account ids');
select throws_ok($$select * from fern.memories$$, '42501', null, 'the analyst cannot read memories');
select throws_ok($$select * from fern.consents$$, '42501', null, 'the analyst cannot read grants');
select throws_ok($$select * from auth.users$$, '42501', null, 'the analyst cannot read auth');
reset role;

select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
update fern.consents set revoked_at = now() where purpose = 'traces' and revoked_at is null;
select is((select count(*)::int from fern.evaluations), 0, 'revocation hides evaluations');
select is((select count(*)::int from fern.failures), 0, 'revocation hides traces');
with changed as (update fern.failures set steps = '[]' returning evaluation_id)
select is((select count(*)::int from changed), 0, 'revocation blocks trace updates');
with changed as (update fern.evaluations set cost_usd = 0 returning id)
select is((select count(*)::int from changed), 0, 'revocation stops direct updates');
select throws_ok($$select fern.upsert_evaluations(evaluations) from fixture$$, 'FR403', null, 'revocation stops corrections');

select is((select count(*)::int from fern.routing_profile()), 0, 'revocation hides the profile');
select is(jsonb_array_length(fern.export_evaluations()), 7, 'the owner can still export evaluations');
select ok(fern.export_evaluations() @> '[{"failure_trace":{"harness_version":"0.178.0"}}]', 'the export includes saved traces');
reset role;
set local role fern_analyst;
select is((select users from fern_analytics.model_failures where category = 'implement'), 1::bigint, 'revocation excludes the account from analytics');
select is((select count(*)::int from fern_analytics.failure_patterns), 0, 'single occurrences are excluded');
reset role;

update fern.failures set created_at = now() - interval '180 days';
select is((select count(*)::int from fern.failures), 2, 'the retention boundary is inclusive');
update fern.failures set created_at = now() - interval '181 days' where user_id = '00000000-0000-4000-8000-00000000000a';
select is((select count(*)::int from fern.failures), 1, 'writes purge traces older than 180 days');
delete from fern.evaluations where user_id = '00000000-0000-4000-8000-00000000000b' and verdict = 'fail';
select is((select count(*)::int from fern.failures), 0, 'deleting the parent cascades to its trace');

-- Anonymous and research access are unavailable.
reset role;
set local role anon;
select throws_ok($$select * from fern.evaluations$$, '42501', null, 'anon cannot reach the schema');
reset role;
select is((select count(*)::int from pg_roles where rolname = 'fern_research'), 0, 'no research role exists');

-- Deleting the account removes every row.
delete from auth.users where id = '00000000-0000-4000-8000-00000000000a';
select is((select count(*)::int from fern.evaluations where user_id = '00000000-0000-4000-8000-00000000000a'), 0, 'an account deletion removes evaluations');
select is((select count(*)::int from fern.memories where user_id = '00000000-0000-4000-8000-00000000000a') + (select count(*)::int from fern.consents where user_id = '00000000-0000-4000-8000-00000000000a'), 0, 'an account deletion cascades');

select * from finish();
rollback;
