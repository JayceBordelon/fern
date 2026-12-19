begin;
select plan(53);

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-00000000000a', 'a@example.com'),
  ('00000000-0000-4000-8000-00000000000b', 'b@example.com');
select fern.ensure_event_partitions(current_date, current_date);

create function pg_temp.act_as(who uuid) returns void language sql as $$
  select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated')::text, true)
$$;

create temp table fixture as select
  '[{"id": "10000000-0000-4000-8000-000000000001", "run_id": "20000000-0000-4000-8000-000000000001", "harness": "claude", "role": "driver", "started_at": "2026-12-18T10:00:00Z"}]'::jsonb as sessions,
  jsonb_build_array(jsonb_build_object('session_id', '10000000-0000-4000-8000-000000000001', 'seq', 0, 'occurred_at', now(), 'kind', 'usage', 'model', 'claude-opus-4-5', 'input_tokens', 10, 'outcome', 'ok')) as events,
  jsonb_build_array(jsonb_build_object('id', '50000000-0000-4000-8000-000000000001', 'occurred_at', now(), 'category', 'implement', 'harness', 'codex', 'model', 'gpt-5', 'cost_usd', 0.5, 'verdict', 'pass')) as evaluations;
grant select on fixture to authenticated;

-- Consent gates traces.
select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
select throws_ok($$insert into fern.sessions (id, run_id, harness, role, started_at) values (gen_random_uuid(), gen_random_uuid(), 'claude', 'driver', now())$$, '42501', null, 'no session without traces consent');
select throws_ok($$select fern.ingest(gen_random_uuid(), (select sessions from fixture), (select events from fixture))$$, 'FR403', null, 'no ingest without traces consent');
select throws_ok($$insert into fern.evaluations (id, occurred_at, category, harness, model, verdict) values (gen_random_uuid(), now(), 'review', 'codex', 'gpt-5', 'pass')$$, '42501', null, 'no evaluation without traces consent');
select throws_ok($$select fern.upsert_evaluations(evaluations) from fixture$$, 'FR403', null, 'no upsert without traces consent');
select lives_ok($$select fern.grant_consent('traces', 1)$$, 'traces consent is granted');
select lives_ok($$select fern.grant_consent('traces', 1)$$, 'granting the same notice again is a no-op');
select is((select count(*)::int from fern.consents), 1, 'one consent row for one notice');
reset role;
update fern.consents set granted_at = granted_at - interval '1 day';
select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
select lives_ok($$select fern.grant_consent('traces', 2)$$, 'a new notice replaces the old grant');
select is((select count(*)::int from fern.consents where revoked_at is null), 1, 'only one grant stays active');
select throws_ok($$insert into fern.consents (purpose, notice_version) values ('traces', 3)$$, '23505', null, 'never two active grants for one purpose');

-- Ingest is idempotent.
select is(fern.ingest('30000000-0000-4000-8000-000000000001', (select sessions from fixture), (select events from fixture)), '{"sessions": 1, "events": 1}'::jsonb, 'a batch is stored');
select is(fern.ingest('30000000-0000-4000-8000-000000000001', (select sessions from fixture), (select events from fixture)), '{"sessions": 0, "events": 0}'::jsonb, 'a replayed batch id changes nothing');
select is(fern.ingest('30000000-0000-4000-8000-000000000002', (select sessions from fixture), (select events from fixture)), '{"sessions": 0, "events": 0}'::jsonb, 'the same rows under a new batch id change nothing');

-- Ownership comes from auth.uid() and the columns accept metadata only.
select throws_ok($$insert into fern.sessions (user_id, id, run_id, harness, role, started_at) values ('00000000-0000-4000-8000-00000000000b', gen_random_uuid(), gen_random_uuid(), 'claude', 'driver', now())$$, '42501', null, 'user_id cannot be set by the caller');
select throws_ok($$insert into fern.events (session_id, seq, occurred_at, kind, outcome, error_code) values ('10000000-0000-4000-8000-000000000001', 9, now(), 'tool', 'ok', 'timeout')$$, '23514', null, 'an error code needs a failed outcome');
select throws_ok($$insert into fern.events (session_id, seq, occurred_at, kind) values ('10000000-0000-4000-8000-000000000001', 9, now(), 'prompt')$$, '23514', null, 'kinds are bounded');
select throws_ok($$insert into fern.events (session_id, seq, occurred_at, kind, tool) values ('10000000-0000-4000-8000-000000000001', 9, now(), 'tool', 'cat /etc/passwd')$$, '23514', null, 'a tool name cannot carry arguments or paths');
select throws_ok($$insert into fern.sessions (id, run_id, harness, role, started_at) values (gen_random_uuid(), gen_random_uuid(), 'cursor', 'driver', now())$$, '23514', null, 'harnesses are bounded');
select throws_ok($$update fern.events set input_tokens = 0$$, '42501', null, 'events are never updated');
select throws_ok($$delete from fern.sessions$$, '42501', null, 'sessions are never deleted by their owner');
select throws_ok(format('select * from fern.%I', 'events_' || to_char(current_date, 'YYYYMMDD')), '42501', null, 'partitions are reachable only through fern.events');

-- Memories need their own consent and bump their revision on every write.
select throws_ok($$insert into fern.memories (id, kind, scope, trigger, instruction, support_count) values (gen_random_uuid(), 'lesson', 'global', 'Always', 'Keep diffs small.', 1)$$, '42501', null, 'no memory without memory consent');
select fern.grant_consent('memory', 1);
insert into fern.memories (id, kind, scope, trigger, instruction, support_count) values ('40000000-0000-4000-8000-000000000001', 'lesson', 'global', 'Always', 'Keep diffs small.', 1);
create temp table first_revision as select revision from fern.memories;
update fern.memories set support_count = 2;
select ok((select revision from fern.memories) > (select revision from first_revision), 'an update bumps the revision');

select throws_ok($$select fern.ingest(gen_random_uuid(), '[]', '[]') from generate_series(1, 60)$$, 'FR429', null, 'over 60 batches a minute is refused');

-- A correction replaces the verdict and clears the failure.
insert into fern.evaluations (id, occurred_at, category, harness, model, verdict, failure)
  values ('50000000-0000-4000-8000-000000000001', now(), 'implement', 'codex', 'gpt-5', 'fail', 'incomplete');
select is(fern.upsert_evaluations((select evaluations from fixture)), 1, 'one evaluation corrected');
select ok((select verdict = 'pass' and failure is null from fern.evaluations), 'the correction updates in place');
select throws_ok($$update fern.evaluations set verdict = 'fail'$$, '23514', null, 'a failure needs a reason');
select throws_ok($$update fern.evaluations set failure = 'other'$$, '23514', null, 'a pass cannot have a reason');
select throws_ok($$update fern.evaluations set verdict = 'fail', failure = 'custom'$$, '23514', null, 'failure reasons are bounded');
select throws_ok($$update fern.evaluations set user_id = gen_random_uuid()$$, '42501', null, 'the owner cannot be changed');

insert into fern.evaluations (id, occurred_at, category, harness, model, cost_usd, verdict, failure) values
  (gen_random_uuid(), now() - interval '2 days', 'implement', 'codex', 'gpt-5', 0.3, 'fail', 'too_slow'),
  (gen_random_uuid(), now() - interval '91 days', 'implement', 'codex', 'gpt-5', 1, 'pass', null),
  (gen_random_uuid(), now(), 'review', 'codex', 'gpt-5', null, 'pass', null),
  (gen_random_uuid(), now(), 'review', 'codex', 'gpt-5-mini', 0.1, 'pass', null),
  (gen_random_uuid(), now(), 'review', 'antigravity', 'gpt-5', 0.2, 'pass', null);
select is((select count(*)::int from fern.routing_profile()), 4, 'category, harness and model each split the profile');
select ok((select n = 2 and passes = 1 and pass_rate = 0.5 and avg_cost_usd = 0.4 and last_at = now()
  from fern.routing_profile() where category = 'implement'), 'the default profile covers the last 90 days');
select is((select n from fern.routing_profile(1) where category = 'implement'), 1::bigint, 'the profile honors the requested window');
select ok((select avg_cost_usd is null from fern.routing_profile() where category = 'review' and harness = 'codex' and model = 'gpt-5'), 'unknown cost stays null');

-- Another user sees and touches none of it.
select pg_temp.act_as('00000000-0000-4000-8000-00000000000b');
select is((select count(*)::int from fern.sessions) + (select count(*)::int from fern.consents) + (select count(*)::int from fern.memories), 0, 'nothing of another user is visible');
select fern.grant_consent('traces', 1);
select throws_ok($$select fern.ingest(gen_random_uuid(), '[]', (select events from fixture))$$, '23503', null, 'events attach only to the caller''s own sessions');
select is((select count(*)::int from fern.evaluations), 0, 'evaluations stay with their owner');
select is((select count(*)::int from fern.routing_profile()), 0, 'profiles stay with their owner');
select is(fern.export_evaluations(), '[]'::jsonb, 'exports stay with their owner');
with changed as (update fern.evaluations set cost_usd = 0 returning id)
select is((select count(*)::int from changed), 0, 'another user cannot change evaluations');
select is(fern.upsert_evaluations((select evaluations from fixture)), 1, 'another user can reuse the task id');

select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
update fern.consents set revoked_at = now() where purpose = 'traces' and revoked_at is null;
select is((select count(*)::int from fern.evaluations), 0, 'revocation hides evaluations');
with changed as (update fern.evaluations set cost_usd = 0 returning id)
select is((select count(*)::int from changed), 0, 'revocation stops direct updates');
select throws_ok($$select fern.upsert_evaluations(evaluations) from fixture$$, 'FR403', null, 'revocation stops corrections');

-- anon has nothing, research reads traces and nothing else.
reset role;
set local role anon;
select throws_ok($$select * from fern.sessions$$, '42501', null, 'anon cannot reach the schema');
reset role;
grant fern_research to postgres;
do $$ begin execute format('grant usage on schema %I to fern_research', (select extnamespace::regnamespace from pg_extension where extname = 'pgtap')); end $$;
set local role fern_research;
select is((select count(*)::int from fern.sessions where user_id = '00000000-0000-4000-8000-00000000000a') + (select count(*)::int from fern.events where user_id = '00000000-0000-4000-8000-00000000000a'), 2, 'research reads sessions and events');
select throws_ok($$select * from auth.users$$, '42501', null, 'research cannot read identities');
select throws_ok($$select * from fern.memories$$, '42501', null, 'research cannot read memories');
select throws_ok($$select * from fern.evaluations$$, '42501', null, 'research cannot read evaluations');
select throws_ok($$select * from fern.routing_profile()$$, '42501', null, 'research cannot read profiles');
select throws_ok($$select fern.export_evaluations()$$, '42501', null, 'research cannot export evaluations');

-- Deleting the account removes every row.
reset role;
delete from auth.users where id = '00000000-0000-4000-8000-00000000000a';
select is((select count(*)::int from fern.evaluations where user_id = '00000000-0000-4000-8000-00000000000a'), 0, 'an account deletion removes evaluations');
select is((select count(*)::int from fern.sessions where user_id = '00000000-0000-4000-8000-00000000000a') + (select count(*)::int from fern.events where user_id = '00000000-0000-4000-8000-00000000000a') + (select count(*)::int from fern.memories where user_id = '00000000-0000-4000-8000-00000000000a') + (select count(*)::int from fern.consents where user_id = '00000000-0000-4000-8000-00000000000a'), 0, 'an account deletion cascades');

select * from finish();
rollback;
