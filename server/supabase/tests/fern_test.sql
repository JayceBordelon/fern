begin;
select plan(94);

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-00000000000a', 'a@example.com'),
  ('00000000-0000-4000-8000-00000000000b', 'b@example.com');

-- Only the two hosted tables and their support objects remain.
select tables_are('fern', array['preferences', 'failures'], 'only preferences and failures exist in fern');
select columns_are('fern', 'preferences', array['user_id', 'document', 'updated_at']);
select columns_are('fern', 'failures', array[
  'id', 'user_id', 'occurred_at', 'harness', 'harness_version', 'model', 'effort', 'role', 'size', 'task', 'task_type',
  'prompt', 'doing', 'blame', 'detected_by', 'kind', 'explanation', 'quota_reset_at', 'repo', 'base_sha', 'head_sha', 'output'
]);
select ok(
  not exists (select 1 from pg_namespace where nspname = 'fern_analytics')
  and not exists (select 1 from pg_roles where rolname = 'fern_analyst')
  and to_regtype('fern.ident') is null
  and to_regclass('fern.memory_revisions') is null,
  'old analytics schema, role, domain and sequence are dropped'
);
select ok(
  to_regprocedure('fern.consented(text)') is null
  and to_regprocedure('fern.grant_consent(text,integer)') is null
  and to_regprocedure('fern.bump_revision()') is null
  and to_regprocedure('fern.purge_memory_tombstones()') is null
  and to_regprocedure('fern.upsert_evaluations(jsonb)') is null
  and to_regprocedure('fern.routing_profile(integer)') is null
  and to_regprocedure('fern.export_evaluations()') is null
  and to_regprocedure('fern.export_page(integer)') is null
  and to_regprocedure('fern.write_memory(uuid,text,text,text,boolean,bigint)') is null
  and to_regprocedure('fern.check_failure()') is null
  and to_regprocedure('fern.clean_failures()') is null
  and to_regprocedure('fern.can_analyze(uuid)') is null
  and to_regprocedure('fern.analysis_owners()') is null,
  'all legacy helper and trigger functions are dropped'
);
select ok(
  exists (
    select 1 from pg_indexes
    where schemaname = 'fern' and tablename = 'failures' and indexname = 'failures_user_occurred'
      and indexdef like '%(user_id, occurred_at DESC)%'
  ),
  'failures has index on (user_id, occurred_at desc)'
);
select has_index('fern', 'failures', 'failures_occurred_at', 'occurred_at', 'the purge finds old failures by an index on occurred_at');

create function pg_temp.act_as(who uuid) returns void language sql as $$
  select set_config('role', 'authenticated', true),
    set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated')::text, true)
$$;

-- Preferences shape and column grants.
select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
select throws_ok($$insert into fern.preferences (user_id, document) values (auth.uid(), '{"version":2,"share_failures":false}')$$, '42501', null, 'caller cannot supply preferences user_id');
select throws_ok($$insert into fern.preferences (document, updated_at) values ('{"version":2,"share_failures":false}', now())$$, '42501', null, 'caller cannot supply preferences updated_at');
select throws_ok($$insert into fern.preferences (document) values ('[]')$$, '23514', null, 'preferences must be an object');
select throws_ok($$insert into fern.preferences (document) values ('"text"')$$, '23514', null, 'preferences cannot be a bare value');
select throws_ok($$insert into fern.preferences (document) values ('{"version":1,"share_failures":false}')$$, '23514', null, 'preferences require version 2');
select throws_ok($$insert into fern.preferences (document) values ('{"version":"2","share_failures":false}')$$, '23514', null, 'version must be a number');
select throws_ok($$insert into fern.preferences (document) values ('{"share_failures":false}')$$, '23514', null, 'version is required');
select throws_ok($$insert into fern.preferences (document) values ('{"version":2}')$$, '23514', null, 'share_failures is required');
select throws_ok($$insert into fern.preferences (document) values ('{"version":2,"share_failures":"true"}')$$, '23514', null, 'share_failures must be boolean');
select throws_ok($$insert into fern.preferences (document) values ('{"version":2,"share_failures":null}')$$, '23514', null, 'share_failures cannot be null');
select throws_ok($$insert into fern.preferences (document) values ('{"version":2,"share_failures":false,"extra":1}')$$, '23514', null, 'unknown preferences keys are rejected');
select throws_ok($$insert into fern.preferences (document) values ('{"version":2,"harness":"","model":"m","share_failures":false}')$$, '23514', null, 'empty harness is rejected');
select throws_ok($$insert into fern.preferences (document) values ('{"version":2,"harness":"claude","model":"   ","share_failures":false}')$$, '23514', null, 'whitespace model is rejected');
select throws_ok($$insert into fern.preferences (document) values ('{"version":2,"harness":"codex","share_failures":false}')$$, '23514', null, 'a harness without a model is rejected');
select throws_ok($$insert into fern.preferences (document) values ('{"version":2,"model":"gpt-6-luna","share_failures":false}')$$, '23514', null, 'a model without a harness is rejected');
select throws_ok($$insert into fern.preferences (document) values ('{"version":2,"harness":"unknown","model":"gpt-6-luna","share_failures":false}')$$, '23514', null, 'an unknown harness is rejected');
select throws_ok($$insert into fern.preferences (document) values ('{"version":2,"harness":"claude","model":123,"share_failures":false}')$$, '23514', null, 'a model that is not a string is rejected');

select lives_ok($$insert into fern.preferences (document) values ('{"version":2,"share_failures":false}')$$, 'minimal preferences document is accepted');
select lives_ok($$update fern.preferences set document = '{"version":2,"harness":null,"model":null,"share_failures":false}'$$, 'null harness and model are accepted');
select lives_ok(
  format($$update fern.preferences set document = '{"version":2,"harness":"%s","model":"m","share_failures":false}'$$, harness),
  harness || ' is accepted as the harness'
) from unnest(array['claude', 'codex', 'agy']) as harness;
-- A caller's own id would pass the policy, so this shows that the column is not granted.
select throws_ok($$update fern.preferences set user_id = auth.uid()$$, '42501', null, 'caller cannot write preferences user_id');
select throws_ok($$update fern.preferences set updated_at = now()$$, '42501', null, 'caller cannot forge preferences updated_at');

reset role;
update fern.preferences set updated_at = now() - interval '1 hour' where user_id = '00000000-0000-4000-8000-00000000000a';
select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
update fern.preferences set document = '{"version":2,"harness":"claude","model":"claude-opus-5-5","share_failures":false}';
select is((select updated_at from fern.preferences), now(), 'updating preferences bumps updated_at');

-- This release refuses every report, also from a client whose user has sharing on.
update fern.preferences set document = document || '{"share_failures":true}';
select throws_ok($$
  insert into fern.failures (occurred_at, output) values (now(), '\x1f8b0800'::bytea)
$$, '42501', null, 'failure insert blocked even when share_failures is true');
update fern.preferences set document = document || '{"share_failures":false}';

-- The rest tests what waits for the next version, so open the policy again inside this transaction.
reset role;
alter policy share_insert on fern.failures with check (
  user_id = (select auth.uid())
  and (select exists (
    select 1 from fern.preferences p
    where p.user_id = (select auth.uid())
      and p.document->>'share_failures' = 'true'
  ))
);
select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');

-- Failure inserts require share_failures = true in preferences.
select throws_ok($$
  insert into fern.failures (occurred_at, output) values (now(), '\x1f8b0800'::bytea)
$$, '42501', null, 'failure insert blocked when share_failures is false');

select pg_temp.act_as('00000000-0000-4000-8000-00000000000b');
select throws_ok($$
  insert into fern.failures (occurred_at, output) values (now(), '\x1f8b0800'::bytea)
$$, '42501', null, 'failure insert blocked when preferences row is absent');

select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
update fern.preferences set document = '{"version":2,"harness":"claude","model":"claude-opus-5-5","share_failures":true}';

select throws_ok($$
  insert into fern.failures (user_id, occurred_at, output) values (auth.uid(), now(), '\x1f8b0800'::bytea)
$$, '42501', null, 'caller cannot supply failure user_id');

-- Valid repo and output failures.
select lives_ok($$
  insert into fern.failures (
    id, occurred_at, harness, harness_version, model, effort, role, size, task,
    prompt, doing, blame, detected_by, kind, explanation, repo, base_sha, head_sha
  ) values (
    '10000000-0000-4000-8000-000000000001', now(), 'claude', '2.1.352', 'claude-opus-5-5', 'high', 'implementer', 'medium', 'implement',
    '\x1f8b0800'::bytea, '["edit","test"]'::jsonb, 'worker', 'follow_up', 'wrong_result', 'missed edge case',
    'org/repo', repeat('a', 40), repeat('b', 40)
  )
$$, 'repo failure with valid SHAs is accepted');

select lives_ok($$
  insert into fern.failures (
    id, occurred_at, harness, model, blame, detected_by, kind, output
  ) values (
    '10000000-0000-4000-8000-000000000002', now() - interval '1 minute', 'codex', 'gpt-6.3-astra',
    'orchestrator', 'worker_failed', 'too_slow', '\x1f8b0800'::bytea
  )
$$, 'output failure without repo or SHAs is accepted');

select throws_ok($$update fern.failures set explanation = 'edited'$$, '42501', null, 'failures cannot be updated');

-- A date in the future would outlive the purge. A few minutes of clock drift pass.
select throws_ok($$
  insert into fern.failures (occurred_at, output) values (now() + interval '6 minutes', '\x1f8b0800'::bytea)
$$, '23514', null, 'a failure in the future is rejected');

select throws_ok($$
  insert into fern.failures (output) values ('\x1f8b0800'::bytea)
$$, '23502', null, 'a failure without a date, which the purge would never find, is rejected');

-- Repo xor output, SHA format, output size, doing array and enum constraints.
select throws_ok($$
  insert into fern.failures (occurred_at) values (now())
$$, '23514', null, 'neither repo nor output is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, repo, base_sha, head_sha, output)
  values (now(), 'org/repo', repeat('a', 40), repeat('b', 40), '\x1f8b0800'::bytea)
$$, '23514', null, 'both repo and output is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, repo, base_sha, head_sha)
  values (now(), '   ', repeat('a', 40), repeat('b', 40))
$$, '23514', null, 'blank repo name is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, repo, head_sha)
  values (now(), 'org/repo', repeat('b', 40))
$$, '23514', null, 'repo without base_sha is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, repo, base_sha)
  values (now(), 'org/repo', repeat('a', 40))
$$, '23514', null, 'repo without head_sha is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, repo, base_sha, head_sha)
  values (now(), 'org/repo', repeat('a', 39), repeat('b', 40))
$$, '23514', null, '39-char SHA is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, repo, base_sha, head_sha)
  values (now(), 'org/repo', repeat('a', 41), repeat('b', 40))
$$, '23514', null, '41-char SHA is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, repo, base_sha, head_sha)
  values (now(), 'org/repo', repeat('A', 40), repeat('b', 40))
$$, '23514', null, 'uppercase hex SHA is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, repo, base_sha, head_sha)
  values (now(), 'org/repo', 'g' || repeat('a', 39), repeat('b', 40))
$$, '23514', null, 'non-hex SHA is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, repo, base_sha, head_sha)
  values (now(), 'org/repo', repeat('a', 40), repeat('b', 39))
$$, '23514', null, 'the format holds for head_sha too');
select throws_ok($$
  insert into fern.failures (occurred_at, base_sha, output)
  values (now(), repeat('a', 40), '\x1f8b0800'::bytea)
$$, '23514', null, 'base_sha without repo is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, head_sha, output)
  values (now(), repeat('b', 40), '\x1f8b0800'::bytea)
$$, '23514', null, 'head_sha without repo is rejected');

select lives_ok($$
  insert into fern.failures (id, occurred_at, output)
  values ('10000000-0000-4000-8000-000000000003', now() - interval '2 minutes', decode(repeat('00', 65536), 'hex'))
$$, 'output of exactly 65536 bytes is accepted');
select throws_ok($$
  insert into fern.failures (occurred_at, output)
  values (now(), decode(repeat('00', 65537), 'hex'))
$$, '23514', null, 'output over 65536 bytes is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, output)
  values (now(), ''::bytea)
$$, '23514', null, 'empty output bytea is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, prompt, output)
  values (now(), ''::bytea, '\x1f8b0800'::bytea)
$$, '23514', null, 'empty prompt bytea is rejected');

select throws_ok($$
  insert into fern.failures (occurred_at, doing, output)
  values (now(), '{}'::jsonb, '\x1f8b0800'::bytea)
$$, '23514', null, 'object doing is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, doing, output)
  values (now(), '"step"'::jsonb, '\x1f8b0800'::bytea)
$$, '23514', null, 'string doing is rejected');
select lives_ok($$
  insert into fern.failures (occurred_at, doing, blame, detected_by, kind, output)
  values (now() + interval '4 minutes', '[]'::jsonb, null, 'retry', 'incomplete', '\x1f8b0800'::bytea)
$$, 'empty doing array, valid retry/incomplete enums and a clock 4 minutes ahead are accepted');
select lives_ok($$
  insert into fern.failures (occurred_at, blame, detected_by, kind, output)
  values (now(), 'worker', 'user', 'broke_something', '\x1f8b0800'::bytea)
$$, 'valid user/broke_something enums are accepted');
select lives_ok($$
  insert into fern.failures (occurred_at, blame, detected_by, kind, output)
  values (now(), 'orchestrator', 'follow_up', 'too_costly', '\x1f8b0800'::bytea)
$$, 'valid orchestrator/too_costly enums are accepted');

select throws_ok($$
  insert into fern.failures (occurred_at, blame, output) values (now(), 'user', '\x1f8b0800'::bytea)
$$, '23514', null, 'invalid blame value is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, blame, output) values (now(), '', '\x1f8b0800'::bytea)
$$, '23514', null, 'empty blame value is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, detected_by, output) values (now(), 'automatic', '\x1f8b0800'::bytea)
$$, '23514', null, 'invalid detected_by value is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, kind, output) values (now(), 'other', '\x1f8b0800'::bytea)
$$, '23514', null, 'legacy other kind is rejected');
select throws_ok($$
  insert into fern.failures (occurred_at, task_type, output) values (now(), 'other', '\x1f8b0800'::bytea)
$$, '23514', null, 'invalid task_type is rejected');
select lives_ok($$
  insert into fern.failures (occurred_at, task_type, output)
  select now(), task_type, '\x1f8b0800'::bytea
  from unnest(array['explore', 'research', 'implement', 'implement_hard', 'review', 'long_horizon', 'quick']) as task_type
$$, 'every kind of work the router knows is accepted as task_type');

-- Another user cannot read, update or delete user A's rows.
select pg_temp.act_as('00000000-0000-4000-8000-00000000000b');
select is((select count(*)::int from fern.preferences), 0, 'user B sees no preferences of user A');
select is((select count(*)::int from fern.failures), 0, 'user B sees no failures of user A');
-- A filter or a returning clause would bring in the select policy and hide a hole in the others. So these
-- commands have neither, and the owner of the tables counts what is left.
select lives_ok($$update fern.preferences set document = '{"version":2,"share_failures":false}'$$, 'an update by user B finds no row of user A');
delete from fern.preferences;
delete from fern.failures;
reset role;
select is((select document->>'share_failures' from fern.preferences where user_id = '00000000-0000-4000-8000-00000000000a'), 'true', 'user B can neither update nor delete user A preferences');
select is((select count(*)::int from fern.failures where user_id = '00000000-0000-4000-8000-00000000000a'), 13, 'user B cannot delete user A failures');
select pg_temp.act_as('00000000-0000-4000-8000-00000000000b');
select throws_ok($$
  insert into fern.failures (occurred_at, output) values (now(), '\x1f8b0800'::bytea)
$$, '42501', null, 'user A share_failures does not authorize user B');

insert into fern.preferences (document) values ('{"version":2,"share_failures":true}');
insert into fern.failures (id, occurred_at, output)
values ('20000000-0000-4000-8000-000000000001', now(), '\x1f8b0800'::bytea);
select is((select count(*)::int from fern.failures), 1, 'user B sees only their own failure');

-- Turning share_failures off blocks new inserts while allowing reads and deletes of own rows.
select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
select is((select count(*)::int from fern.failures), 13, 'user A sees only their own failures');
update fern.preferences set document = '{"version":2,"harness":"claude","model":"claude-opus-5-5","share_failures":false}';
select throws_ok($$
  insert into fern.failures (occurred_at, output) values (now(), '\x1f8b0800'::bytea)
$$, '42501', null, 'disabling share_failures blocks new failure inserts');
select is((select count(*)::int from fern.failures), 13, 'user A can still read existing failures after disabling share_failures');
delete from fern.failures where id = '10000000-0000-4000-8000-000000000003';
select is((select count(*)::int from fern.failures), 12, 'user A can delete their own failure');
delete from fern.preferences;
select is((select count(*)::int from fern.preferences), 0, 'user A can delete their own preferences');

-- Purge deletes failures older than 180 days across accounts.
reset role;
update fern.failures set occurred_at = now() - interval '181 days' where id = '10000000-0000-4000-8000-000000000001';
update fern.failures set occurred_at = now() - interval '179 days 23 hours' where id = '10000000-0000-4000-8000-000000000002';
select pg_temp.act_as('00000000-0000-4000-8000-00000000000b');
select lives_ok($$select fern.purge_old_failures()$$, 'authenticated user can invoke purge_old_failures');
reset role;
select is(
  (select count(*)::int from fern.failures where id = '10000000-0000-4000-8000-000000000001'),
  0,
  'failures older than 180 days are purged'
);
select is(
  (select count(*)::int from fern.failures where id = '10000000-0000-4000-8000-000000000002'),
  1,
  'failures within 180 days are kept'
);

-- A daily pg_cron job runs the purge, so reports expire even when nobody uploads.
select is((select count(*)::int from cron.job where jobname = 'fern-purge-old-failures'), 1, 'the purge job exists exactly once');
select is((select schedule from cron.job where jobname = 'fern-purge-old-failures'), '17 3 * * *', 'the purge job runs daily');
select is((select command from cron.job where jobname = 'fern-purge-old-failures'), 'select fern.purge_old_failures()', 'the purge job calls purge_old_failures');
select is((select username from cron.job where jobname = 'fern-purge-old-failures'), 'postgres', 'the purge job runs as postgres');
insert into fern.failures (id, user_id, occurred_at, output)
select gen_random_uuid(), '00000000-0000-4000-8000-00000000000a', now() - interval '181 days', '\x1f8b0800'::bytea
from generate_series(1, 2500);
insert into fern.failures (id, user_id, occurred_at, output)
values ('30000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-00000000000a', now() - interval '179 days', '\x1f8b0800'::bytea);
select fern.purge_old_failures();
select is((select count(*)::int from fern.failures where occurred_at < now() - interval '180 days'), 0, 'a backlog of 2500 old failures is purged in one run');
select is((select count(*)::int from fern.failures where id = '30000000-0000-4000-8000-000000000001'), 1, 'a failure of 179 days stays');

-- Anonymous role cannot touch either table.
set local role anon;
select throws_ok($$select * from fern.preferences$$, '42501', null, 'anon cannot read preferences');
select throws_ok($$select * from fern.failures$$, '42501', null, 'anon cannot read failures');
reset role;

-- Account deletion cascades to both tables without touching other users.
insert into fern.preferences (user_id, document)
values ('00000000-0000-4000-8000-00000000000a', '{"version":2,"share_failures":false}');
delete from auth.users where id = '00000000-0000-4000-8000-00000000000a';
select is(
  (select count(*)::int from fern.preferences where user_id = '00000000-0000-4000-8000-00000000000a'),
  0,
  'deleting account cascades preferences'
);
select is(
  (select count(*)::int from fern.failures where user_id = '00000000-0000-4000-8000-00000000000a'),
  0,
  'deleting account cascades failures'
);
select is(
  (select count(*)::int from fern.preferences where user_id = '00000000-0000-4000-8000-00000000000b')
  + (select count(*)::int from fern.failures where user_id = '00000000-0000-4000-8000-00000000000b'),
  2,
  'deleting user A leaves user B rows intact'
);

select * from finish();
rollback;
