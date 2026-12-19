create index failures_nonempty on fern.failures (user_id, evaluation_id) where step_count > 0;
create index evaluations_owner_time on fern.evaluations (user_id, occurred_at, id);
create index evaluations_time on fern.evaluations (occurred_at);
create index memories_deleted on fern.memories (user_id, deleted_at) where deleted_at is not null;

-- The analyst has no schema usage. Only the policies can resolve this function.
create function fern.analysis_owners() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select user_id from fern.consents
  where purpose = 'traces' and notice_version >= 3 and revoked_at is null
$$;
revoke execute on function fern.analysis_owners() from public;
grant execute on function fern.analysis_owners() to fern_analyst;
alter policy analyst_read on fern.evaluations using (user_id in (select fern.analysis_owners()));
alter policy analyst_read on fern.failures using (user_id in (select fern.analysis_owners()));

-- Evaluate stable identity and consent checks once per statement.
alter policy own on fern.consents using (user_id = (select auth.uid()));
alter policy grant_own on fern.consents with check (user_id = (select auth.uid()));
alter policy revoke_own on fern.consents using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
alter policy own on fern.memories using (user_id = (select auth.uid()));
alter policy memory_consented on fern.memories with check (user_id = (select auth.uid()) and (select fern.consented('memory')));
alter policy memory_consented_update on fern.memories using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()) and (select fern.consented('memory')));
alter policy own on fern.evaluations using (user_id = (select auth.uid()) and (select fern.consented('traces')));
alter policy traces_consented on fern.evaluations with check (user_id = (select auth.uid()) and (select fern.consented('traces')));
alter policy traces_consented_update on fern.evaluations using (user_id = (select auth.uid()) and (select fern.consented('traces'))) with check (user_id = (select auth.uid()) and (select fern.consented('traces')));
alter policy own on fern.failures using (user_id = (select auth.uid()) and (select fern.consented('traces')));
alter policy traces_consented on fern.failures with check (user_id = (select auth.uid()) and (select fern.consented('traces')));
alter policy traces_consented_update on fern.failures using (user_id = (select auth.uid()) and (select fern.consented('traces'))) with check (user_id = (select auth.uid()) and (select fern.consented('traces')));

create or replace function fern.routing_profile(days integer default 90)
returns table (category fern.ident, harness text, model fern.ident, n bigint, passes bigint, pass_rate numeric, avg_cost_usd numeric, last_at timestamptz)
language sql stable security invoker set search_path = ''
as $$
  select e.category, e.harness, e.model, count(*), count(*) filter (where e.verdict = 'pass'),
    avg((e.verdict = 'pass')::integer), avg(e.cost_usd), max(e.occurred_at)
  from fern.evaluations e
  where e.user_id = auth.uid() and e.occurred_at between (case when days >= 2450000 then '-infinity'::timestamptz else now() - days * interval '24 hours' end) and now()
  group by e.category, e.harness, e.model
  order by e.category, e.harness, e.model
$$;

-- Skip rows another upload is already purging.
create or replace function fern.clean_failures() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_table_name = 'evaluations' then
    delete from fern.failures where user_id = new.user_id and evaluation_id = new.id;
  else
    delete from fern.failures where ctid in (
      select ctid from fern.failures where created_at < now() - interval '180 days'
      order by created_at limit 1000 for update skip locked
    );
  end if;
  return null;
end
$$;

-- Keep consent, revision checks and the conflict response in one round trip.
create function fern.write_memory(mid uuid, filename text, category text, content text, deleted boolean, base_revision bigint)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  saved jsonb;
begin
  if not fern.consented('memory') then
    return jsonb_build_object('status', 403, 'body', jsonb_build_object('error', 'consent_required', 'detail', 'memory consent is not active'));
  end if;
  if base_revision is null then
    insert into fern.memories as m (id, name, kind, instruction)
    values (mid, filename, category, content)
    on conflict (user_id, id) do nothing returning to_jsonb(m) - 'user_id' into saved;
  else
    update fern.memories as m set name = filename, kind = category, instruction = content,
      deleted_at = case when deleted then coalesce(m.deleted_at, now()) end
      where m.id = mid and m.revision = base_revision returning to_jsonb(m) - 'user_id' into saved;
  end if;
  if found then
    return jsonb_build_object('status', 200, 'body', jsonb_build_object('memory', saved));
  end if;
  select to_jsonb(m) - 'user_id' into saved from fern.memories m where m.id = mid;
  if found then
    return jsonb_build_object('status', 409, 'body', jsonb_build_object('error', 'conflict', 'memory', saved));
  end if;
  return jsonb_build_object('status', 404, 'body', jsonb_build_object('error', 'not_found', 'detail', 'no memory with that id'));
end
$$;

-- Like export_evaluations, allow the owner to export records after revoking consent.
create function fern.export_page(page integer) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'consents', (select coalesce(jsonb_agg(to_jsonb(c) - 'user_id' order by c.granted_at, c.purpose), '[]'::jsonb)
      from (select * from fern.consents where user_id = auth.uid() order by granted_at, purpose limit 100 offset (page::bigint - 1) * 100) c),
    'memories', (select coalesce(jsonb_agg(to_jsonb(m) - 'user_id' order by m.revision), '[]'::jsonb)
      from (select * from fern.memories where user_id = auth.uid() order by revision limit 100 offset (page::bigint - 1) * 100) m),
    'evaluations', (select coalesce(jsonb_agg((to_jsonb(e) - 'user_id') ||
      case when f.evaluation_id is null then '{}'::jsonb else
        jsonb_build_object('failure_trace', jsonb_build_object('harness_version', f.harness_version, 'steps', f.steps))
      end order by e.occurred_at, e.id), '[]'::jsonb)
      from (select * from fern.evaluations where user_id = auth.uid() order by occurred_at, id limit 100 offset (page::bigint - 1) * 100) e
      left join fern.failures f on f.user_id = e.user_id and f.evaluation_id = e.id)
  )
$$;

revoke execute on function fern.write_memory(uuid, text, text, text, boolean, bigint), fern.export_page(integer) from public;
grant execute on function fern.write_memory(uuid, text, text, text, boolean, bigint), fern.export_page(integer) to authenticated;
