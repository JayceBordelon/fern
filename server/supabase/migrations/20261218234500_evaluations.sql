create table fern.evaluations (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  id uuid not null,
  session_id uuid,
  occurred_at timestamptz not null,
  category fern.ident not null,
  subcategory fern.ident,
  harness text not null check (harness in ('claude', 'codex', 'antigravity')),
  model fern.ident not null,
  effort fern.ident,
  input_tokens integer check (input_tokens >= 0),
  output_tokens integer check (output_tokens >= 0),
  cost_usd numeric(10,4) check (cost_usd >= 0 and cost_usd <> 'NaN'),
  verdict text not null check (verdict in ('pass', 'fail')),
  failure text check (failure in ('wrong_result', 'incomplete', 'broke_something', 'too_slow', 'too_costly', 'other')),
  primary key (user_id, id),
  check ((verdict = 'fail') = (failure is not null))
);

create index evaluations_category_model on fern.evaluations (user_id, category, model);

alter table fern.evaluations enable row level security;
create policy own on fern.evaluations for select to authenticated using (user_id = auth.uid() and fern.consented('traces'));
create policy traces_consented on fern.evaluations for insert to authenticated with check (user_id = auth.uid() and fern.consented('traces'));
create policy traces_consented_update on fern.evaluations for update to authenticated
  using (user_id = auth.uid() and fern.consented('traces')) with check (user_id = auth.uid() and fern.consented('traces'));

grant select,
  insert (id, session_id, occurred_at, category, subcategory, harness, model, effort, input_tokens, output_tokens, cost_usd, verdict, failure),
  update (session_id, occurred_at, category, subcategory, harness, model, effort, input_tokens, output_tokens, cost_usd, verdict, failure)
  on fern.evaluations to authenticated;

create function fern.upsert_evaluations(rows jsonb) returns integer
language plpgsql set search_path = ''
as $$
declare
  written integer;
begin
  if not fern.consented('traces') then
    raise exception 'traces consent is not active' using errcode = 'FR403';
  end if;
  insert into fern.evaluations (id, session_id, occurred_at, category, subcategory, harness, model, effort, input_tokens, output_tokens, cost_usd, verdict, failure)
    select id, session_id, occurred_at, category, subcategory, harness, model, effort, input_tokens, output_tokens, cost_usd, verdict, failure
    from jsonb_populate_recordset(null::fern.evaluations, rows)
    on conflict (user_id, id) do update set
      session_id = excluded.session_id, occurred_at = excluded.occurred_at, category = excluded.category,
      subcategory = excluded.subcategory, harness = excluded.harness, model = excluded.model, effort = excluded.effort,
      input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, cost_usd = excluded.cost_usd,
      verdict = excluded.verdict, failure = excluded.failure;
  get diagnostics written = row_count;
  return written;
end
$$;

create function fern.routing_profile(days integer default 90)
returns table (category fern.ident, harness text, model fern.ident, n bigint, passes bigint, pass_rate numeric, avg_cost_usd numeric, last_at timestamptz)
language sql stable security invoker set search_path = ''
as $$
  select e.category, e.harness, e.model, count(*), count(*) filter (where e.verdict = 'pass'),
    avg((e.verdict = 'pass')::integer), avg(e.cost_usd), max(e.occurred_at)
  from fern.evaluations e
  where e.user_id = auth.uid() and now() - e.occurred_at between interval '0' and make_interval(days => days)
  group by e.category, e.harness, e.model
  order by e.category, e.harness, e.model
$$;

-- The owner can still export stored evaluations after revoking traces consent.
create function fern.export_evaluations() returns jsonb
language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(e) - 'user_id' order by e.occurred_at, e.id), '[]'::jsonb)
  from fern.evaluations e where e.user_id = auth.uid()
$$;

revoke execute on function fern.upsert_evaluations(jsonb), fern.routing_profile(integer), fern.export_evaluations() from public;
grant execute on function fern.upsert_evaluations(jsonb), fern.routing_profile(integer), fern.export_evaluations() to authenticated;
