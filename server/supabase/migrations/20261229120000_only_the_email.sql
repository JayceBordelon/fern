-- The account shrinks to an email address. Everything else that Fern kept online goes, and Auth keeps
-- no name and no picture.

select cron.unschedule(jobname) from cron.job where jobname = 'fern-purge-old-failures';

drop schema fern cascade;

-- Outside the auth schema, which belongs to Auth, and outside the Data API.
create schema email_only;

-- What Auth itself uses of a Google identity. A list of what stays also drops fields that come later.
create function email_only.reduce(data jsonb) returns jsonb
language sql immutable set search_path = ''
as $$
  select case when jsonb_typeof(data) = 'object' then coalesce((
    select jsonb_object_agg(key, value) from jsonb_each(data)
    where key in ('iss', 'sub', 'provider_id', 'email', 'email_verified', 'phone_verified')
  ), '{}') else data end
$$;

-- Auth writes these fields again at every sign-in, so they are reduced on the way in. It runs as its
-- owner, because Auth's role has no rights here.
create function email_only.keep() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  case tg_table_name
    when 'users' then new.raw_user_meta_data := email_only.reduce(new.raw_user_meta_data);
    when 'identities' then new.identity_data := email_only.reduce(new.identity_data);
    -- Auth copies the full name of the user into each entry.
    when 'audit_log_entries' then
      if json_typeof(new.payload) = 'object' then
        new.payload := (new.payload::jsonb - 'actor_name')::json;
      end if;
  end case;
  return new;
end
$$;

revoke all on function email_only.reduce(jsonb), email_only.keep() from public;

create trigger email_only before insert or update of raw_user_meta_data on auth.users
  for each row execute function email_only.keep();
create trigger email_only before insert or update of identity_data on auth.identities
  for each row execute function email_only.keep();
create trigger email_only before insert or update of payload on auth.audit_log_entries
  for each row execute function email_only.keep();

-- The triggers reduce what is already stored.
update auth.users set raw_user_meta_data = raw_user_meta_data;
update auth.identities set identity_data = identity_data;
update auth.audit_log_entries set payload = payload;
