-- Fern's hosted store. The schema stays out of the Data API, so the api Edge Function is the only way in.
-- Rows carry metadata only: ids, names, counts, durations and outcomes. Never prompts, responses, file contents,
-- paths, command arguments or secrets.

create schema fern;

create role fern_research nologin;

grant usage on schema fern to authenticated, fern_research;

-- Model, tool, role and scope names: one short word with no spaces or slashes, so no path or argument fits.
create domain fern.ident as text check (value ~ '^[A-Za-z0-9][A-Za-z0-9_.:\[\]-]{0,127}$');

create table fern.consents (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  purpose text not null check (purpose in ('memory', 'traces')),
  notice_version integer not null check (notice_version > 0),
  granted_at timestamptz not null default now(),
  revoked_at timestamptz check (revoked_at >= granted_at),
  primary key (user_id, purpose, granted_at)
);

create unique index consents_active on fern.consents (user_id, purpose) where revoked_at is null;

create function fern.consented(purpose text) returns boolean
language sql stable set search_path = ''
as $$
  select exists (select 1 from fern.consents c where c.user_id = auth.uid() and c.purpose = consented.purpose and c.revoked_at is null)
$$;

create table fern.sessions (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  id uuid not null,
  run_id uuid not null,
  parent_id uuid check (parent_id <> id),
  harness text not null check (harness in ('claude', 'codex', 'antigravity')),
  harness_version fern.ident,
  role fern.ident not null,
  started_at timestamptz not null,
  primary key (user_id, id),
  foreign key (user_id, parent_id) references fern.sessions (user_id, id)
);

create index sessions_run on fern.sessions (user_id, run_id);

create table fern.events (
  user_id uuid not null default auth.uid(),
  session_id uuid not null,
  seq integer not null check (seq >= 0),
  occurred_at timestamptz not null,
  turn integer check (turn >= 0),
  kind text not null check (kind in ('usage', 'tool', 'compaction', 'clear', 'agent_start', 'agent_end')),
  operation_id uuid,
  attempt integer check (attempt >= 1),
  model fern.ident,
  effort fern.ident,
  tool fern.ident,
  outcome text check (outcome in ('ok', 'failed', 'cancelled')),
  error_code text check (error_code in ('permission_denied', 'missing_dependency', 'invalid_arguments', 'test_failed', 'rate_limited', 'context_exhausted', 'timeout', 'provider_error', 'unknown')),
  input_tokens integer check (input_tokens >= 0),
  output_tokens integer check (output_tokens >= 0),
  duration_ms integer check (duration_ms >= 0),
  primary key (user_id, session_id, occurred_at, seq),
  foreign key (user_id, session_id) references fern.sessions (user_id, id) on delete cascade,
  check (error_code is null or outcome = 'failed')
) partition by range (occurred_at);

-- One partition per UTC day. The api function calls it for the days a batch covers, and it can be run by hand
-- to lay down days ahead.
create function fern.ensure_event_partitions(first date, last date) returns void
language plpgsql set search_path = ''
as $$
declare
  day date;
begin
  perform pg_advisory_xact_lock(hashtext('fern.events partitions'));
  for day in select generate_series(first, last, interval '1 day')::date loop
    if to_regclass(format('fern.events_%s', to_char(day, 'YYYYMMDD'))) is null then
      execute format('create table fern.%I partition of fern.events for values from (%L) to (%L)',
        'events_' || to_char(day, 'YYYYMMDD'), day::text || ' 00:00+00', (day + 1)::text || ' 00:00+00');
    end if;
  end loop;
end
$$;

revoke execute on function fern.ensure_event_partitions(date, date) from public;

create sequence fern.memory_revisions;

create table fern.memories (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  id uuid not null,
  kind text not null check (kind in ('lesson', 'preference')),
  scope fern.ident not null,
  trigger text not null check (length(trigger) between 1 and 500),
  instruction text not null check (length(instruction) between 1 and 2000),
  support_count integer not null check (support_count >= 1),
  source_session_id uuid,
  revision bigint not null default nextval('fern.memory_revisions'),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id)
);

create index memories_revision on fern.memories (user_id, revision);
create index memories_scope on fern.memories (user_id, scope, kind);

create function fern.bump_revision() returns trigger
language plpgsql set search_path = ''
as $$
begin
  new.revision := nextval('fern.memory_revisions');
  new.updated_at := now();
  return new;
end
$$;

create trigger bump_revision before update on fern.memories for each row execute function fern.bump_revision();

-- Accepted ingest batches, kept for a day for replays and the per-user rate limit.
create table fern.batches (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  id uuid not null,
  received_at timestamptz not null default now(),
  primary key (user_id, id)
);

create index batches_received on fern.batches (user_id, received_at);

alter table fern.consents enable row level security;
alter table fern.sessions enable row level security;
alter table fern.events enable row level security;
alter table fern.memories enable row level security;
alter table fern.batches enable row level security;

create policy own on fern.consents for select to authenticated using (user_id = auth.uid());
create policy grant_own on fern.consents for insert to authenticated with check (user_id = auth.uid());
create policy revoke_own on fern.consents for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy own on fern.sessions for select to authenticated using (user_id = auth.uid());
create policy traces_consented on fern.sessions for insert to authenticated with check (user_id = auth.uid() and fern.consented('traces'));
create policy research on fern.sessions for select to fern_research using (true);

create policy own on fern.events for select to authenticated using (user_id = auth.uid());
create policy traces_consented on fern.events for insert to authenticated with check (user_id = auth.uid() and fern.consented('traces'));
create policy research on fern.events for select to fern_research using (true);

create policy own on fern.memories for select to authenticated using (user_id = auth.uid());
create policy memory_consented on fern.memories for insert to authenticated with check (user_id = auth.uid() and fern.consented('memory'));
create policy memory_consented_update on fern.memories for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid() and fern.consented('memory'));

create policy own on fern.batches for select to authenticated using (user_id = auth.uid());
create policy own_insert on fern.batches for insert to authenticated with check (user_id = auth.uid());
create policy own_delete on fern.batches for delete to authenticated using (user_id = auth.uid());

grant select, insert (purpose, notice_version), update (revoked_at) on fern.consents to authenticated;
grant select, insert (id, run_id, parent_id, harness, harness_version, role, started_at) on fern.sessions to authenticated;
grant select, insert (session_id, seq, occurred_at, turn, kind, operation_id, attempt, model, effort, tool, outcome, error_code, input_tokens, output_tokens, duration_ms) on fern.events to authenticated;
grant select, insert (id, kind, scope, trigger, instruction, support_count, source_session_id), update (kind, scope, trigger, instruction, support_count, source_session_id, deleted_at) on fern.memories to authenticated;
grant usage on sequence fern.memory_revisions to authenticated;
grant select, insert (id), delete on fern.batches to authenticated;

grant select on fern.sessions, fern.events to fern_research;

-- One batch in one transaction, as the caller. A replayed batch id changes nothing. Over 60 batches a minute
-- raises FR429 with the seconds to wait as its detail.
create function fern.ingest(batch uuid, session_rows jsonb, event_rows jsonb) returns jsonb
language plpgsql set search_path = ''
as $$
declare
  recent integer;
  oldest timestamptz;
  new_sessions integer;
  new_events integer;
begin
  if not fern.consented('traces') then
    raise exception 'traces consent is not active' using errcode = 'FR403';
  end if;
  delete from fern.batches b where b.user_id = auth.uid() and b.received_at < now() - interval '1 day';
  insert into fern.batches (id) values (batch) on conflict do nothing;
  if not found then
    return jsonb_build_object('sessions', 0, 'events', 0);
  end if;
  select count(*), min(b.received_at) into recent, oldest from fern.batches b
    where b.user_id = auth.uid() and b.received_at > now() - interval '1 minute';
  if recent > 60 then
    raise exception 'too many batches' using errcode = 'FR429',
      detail = greatest(1, ceil(extract(epoch from oldest + interval '1 minute' - now())))::text;
  end if;
  insert into fern.sessions (id, run_id, parent_id, harness, harness_version, role, started_at)
    select * from jsonb_to_recordset(session_rows) as s (id uuid, run_id uuid, parent_id uuid, harness text, harness_version text, role text, started_at timestamptz)
    on conflict do nothing;
  get diagnostics new_sessions = row_count;
  insert into fern.events (session_id, seq, occurred_at, turn, kind, operation_id, attempt, model, effort, tool, outcome, error_code, input_tokens, output_tokens, duration_ms)
    select * from jsonb_to_recordset(event_rows) as e (session_id uuid, seq integer, occurred_at timestamptz, turn integer, kind text, operation_id uuid, attempt integer, model text, effort text, tool text, outcome text, error_code text, input_tokens integer, output_tokens integer, duration_ms integer)
    on conflict do nothing;
  get diagnostics new_events = row_count;
  return jsonb_build_object('sessions', new_sessions, 'events', new_events);
end
$$;

-- Grants a purpose under a notice version, revoking any active grant under another version.
create function fern.grant_consent(purpose text, notice_version integer) returns jsonb
language plpgsql set search_path = ''
as $$
declare
  granted fern.consents;
begin
  select * into granted from fern.consents c
    where c.user_id = auth.uid() and c.purpose = grant_consent.purpose and c.revoked_at is null;
  if found and granted.notice_version = grant_consent.notice_version then
    return to_jsonb(granted) - 'user_id';
  end if;
  update fern.consents c set revoked_at = now()
    where c.user_id = auth.uid() and c.purpose = grant_consent.purpose and c.revoked_at is null;
  insert into fern.consents (purpose, notice_version) values (grant_consent.purpose, grant_consent.notice_version)
    returning * into granted;
  return to_jsonb(granted) - 'user_id';
end
$$;
