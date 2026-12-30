# Heldout sign-in

Supabase Auth signs people in with Google and keeps their email address. There is no API and no table of our own. [What Auth stores](../docs/account.md#what-is-kept-online) is on the account page.

| File | Holds |
|---|---|
| `supabase/config.toml` | The Google provider and the address on this computer that a sign-in returns to |
| `supabase/migrations` | A store that Heldout no longer uses, and `20261229120000_only_the_email.sql`, which drops it. The hosted project knows the files by the number in front, so never change one |
| `supabase/tests` | A pgTAP test of what is left |

## Only the email

- Supabase asks Google for `email` and `profile`, and has no setting to leave `profile` out. So the app fetches the address of Google's page itself and asks for `openid email` before it opens a browser.
- Triggers on `auth.users`, `auth.identities` and `auth.audit_log_entries` drop names, pictures and unknown fields before they are stored.
- The migration ran against an embedded Postgres with stand-ins for `auth` and `pg_cron`, and CI runs it on a local Supabase. Only the hosted project shows whether its `postgres` role may add these triggers and update these rows.

## Test locally

Needs Docker. `config.toml` reads the Google credentials from the environment, and tests accept any value.

```sh
cd server
export SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID=local
export SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET=local
npx supabase start
npx supabase test db
npx supabase stop
```

## Before a release

Only maintainers do this, in this order.

1. In the Google Cloud console, under Google Auth Platform, Data access: leave only the scopes `openid` and `email`. The app stays External, and its web client keeps the redirect URI `https://<project-ref>.supabase.co/auth/v1/callback`.
2. In the Supabase dashboard, under Authentication, Sign In / Providers: check that Google is on and Email is off. Under URL Configuration, check that `http://127.0.0.1:4319/auth/callback` is allowed.
3. Under Authentication, Configuration, Audit Logs: turn off writing them to the database, or keep it and rely on the trigger. The platform's own logs are out of its reach.
4. Apply the migration. It deletes the stored settings of every user for good. Then delete the function `api`, which nothing calls any more. With version 3.8 of the Supabase CLI, `db push` goes to the local stack unless it has `--remote`. Its `Target:` line names the database, so read it in the dry run first. The other commands go to the linked project.

```sh
cd server
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase db push --remote --dry-run
npx supabase db push --remote
npx supabase functions delete api
```

5. Check in the SQL editor that this returns 0, sign in once with the new version, and check again:

```sql
select count(*) from auth.users u left join auth.identities i on i.user_id = u.id
where u.raw_user_meta_data ?| array['name', 'full_name', 'picture', 'avatar_url']
   or i.identity_data ?| array['name', 'full_name', 'picture', 'avatar_url'];
```

If a sign-in fails after the migration, drop the three triggers named `email_only` first and look for the reason after.

Run `config push` only when `config.toml` changed, after `npx supabase config diff`:

```sh
SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID=<client id> SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET=<client secret> npx supabase config push
```

**Never run `config push` without both variables, or it clears the Google credentials.**

## Delete an account

Somebody who asks for it is deleted under Authentication, Users. Their identity and sessions go with them. Entries of the audit log stay until they are deleted there.
