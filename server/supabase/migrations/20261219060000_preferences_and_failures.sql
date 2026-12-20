-- Replace the old hosted store with two tables: fern.preferences and fern.failures.

drop view fern_analytics.model_failures, fern_analytics.failure_modes, fern_analytics.failure_patterns;
drop schema fern_analytics;

drop function fern.upsert_evaluations(jsonb);
drop function fern.routing_profile(integer);
drop function fern.export_evaluations();
drop function fern.export_page(integer);
drop function fern.write_memory(uuid, text, text, text, boolean, bigint);
drop function fern.grant_consent(text, integer);

drop table fern.failures;
drop table fern.evaluations;
drop table fern.memories;
drop table fern.consents;

drop function fern.check_failure();
drop function fern.clean_failures();
drop function fern.bump_revision();
drop function fern.purge_memory_tombstones();
drop function fern.consented(text);
drop function fern.can_analyze(uuid);
drop function fern.analysis_owners();
drop sequence fern.memory_revisions;
drop domain fern.ident;
drop role fern_analyst;

create table fern.preferences (
  user_id uuid primary key default auth.uid() references auth.users on delete cascade,
  document jsonb not null,
  updated_at timestamptz not null default now(),
  constraint preferences_document_shape check (
    jsonb_typeof(document) = 'object'
    and document - array['version', 'harness', 'model', 'share_failures'] = '{}'::jsonb
    and document ? 'version'
    and document->'version' = '2'::jsonb
    and document ? 'share_failures'
    and jsonb_typeof(document->'share_failures') = 'boolean'
    and (
      (document->>'harness' is null and document->>'model' is null)
      or (document->>'harness' is not null and document->>'harness' in ('claude', 'codex', 'agy')
        and document->>'model' is not null and jsonb_typeof(document->'model') = 'string'
        and document->>'model' ~ '[^[:space:]]')
    )
  )
);

create function fern.touch_preferences_updated_at() returns trigger
language plpgsql set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end
$$;

revoke execute on function fern.touch_preferences_updated_at() from public;
create trigger touch_preferences_updated_at before update on fern.preferences
  for each row execute function fern.touch_preferences_updated_at();

create table fern.failures (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  occurred_at timestamptz not null,
  harness text,
  harness_version text,
  model text,
  effort text,
  role text,
  size text,
  task text,
  task_type text check (task_type in ('explore', 'research', 'implement', 'implement_hard', 'review', 'long_horizon', 'quick')),
  prompt bytea,
  doing jsonb,
  blame text,
  detected_by text,
  kind text,
  explanation text,
  quota_reset_at timestamptz,
  repo text,
  base_sha text,
  head_sha text,
  output bytea,
  constraint failures_prompt_nonempty check (prompt is null or octet_length(prompt) > 0),
  constraint failures_doing_array check (doing is null or jsonb_typeof(doing) = 'array'),
  constraint failures_blame_check check (blame in ('worker', 'orchestrator')),
  constraint failures_detected_by_check check (detected_by in ('follow_up', 'retry', 'worker_failed', 'user')),
  constraint failures_kind_check check (kind in ('wrong_result', 'incomplete', 'broke_something', 'too_slow', 'too_costly')),
  constraint failures_output_size check (output is null or octet_length(output) between 1 and 65536),
  constraint failures_repo_or_output check ((repo is not null) <> (output is not null)),
  constraint failures_repo_shas check (
    (repo is not null and length(btrim(repo)) > 0
      and base_sha is not null and base_sha ~ '^[0-9a-f]{40}$'
      and head_sha is not null and head_sha ~ '^[0-9a-f]{40}$')
    or (repo is null and base_sha is null and head_sha is null)
  )
);

create index failures_user_occurred on fern.failures (user_id, occurred_at desc);
create index failures_occurred_at on fern.failures (occurred_at);

alter table fern.preferences enable row level security;
alter table fern.failures enable row level security;

create policy own_select on fern.preferences for select to authenticated
  using (user_id = (select auth.uid()));
create policy own_insert on fern.preferences for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy own_update on fern.preferences for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy own_delete on fern.preferences for delete to authenticated
  using (user_id = (select auth.uid()));

create policy own_select on fern.failures for select to authenticated
  using (user_id = (select auth.uid()));
create policy share_insert on fern.failures for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and (select exists (
      select 1 from fern.preferences p
      where p.user_id = (select auth.uid())
        and p.document->>'share_failures' = 'true'
    ))
  );
create policy own_delete on fern.failures for delete to authenticated
  using (user_id = (select auth.uid()));

grant select, insert (document), update (document), delete on fern.preferences to authenticated;
grant select,
  insert (id, occurred_at, harness, harness_version, model, effort, role, size, task, task_type, prompt, doing, blame, detected_by, kind, explanation, quota_reset_at, repo, base_sha, head_sha, output),
  delete
  on fern.failures to authenticated;

create function fern.purge_old_failures() returns void
language plpgsql security definer set search_path = ''
as $$
begin
  delete from fern.failures where ctid in (
    select ctid from fern.failures
    where occurred_at < now() - interval '180 days'
    order by occurred_at
    limit 1000
    for update skip locked
  );
end
$$;

revoke execute on function fern.purge_old_failures() from public;
grant execute on function fern.purge_old_failures() to authenticated;
