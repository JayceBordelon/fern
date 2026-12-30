# Heldout sign-in

Supabase Auth signs people in with Google and keeps their email address. There is no API and no table of our own. [What Auth stores](../docs/account.md#what-is-kept-online) is on the account page.

| File | Holds |
|---|---|
| `supabase/config.toml` | The Google provider and the address on this computer that a sign-in returns to |
| `supabase/migrations` | The hosted store of earlier versions, and `20261229120000_only_the_email.sql`, which drops it |
| `supabase/tests` | A pgTAP test of what is left |

## Only the email

- Supabase asks Google for `email` and `profile`, and has no setting to leave `profile` out. So the app fetches the address of Google's page itself and asks for `openid email` before it opens a browser.
- Triggers on `auth.users`, `auth.identities` and `auth.audit_log_entries` drop names, pictures and unknown fields before they are stored. They also cover 1.1.0, which still asks for `profile`.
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
4. Apply the migration. It deletes the stored settings of every user for good. Then delete the function that 1.1.0 calls. That version keeps its settings on the computer from then on.

```sh
cd server
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase db push --dry-run
npx supabase db push
npx supabase functions delete api
```

5. Check in the SQL editor that this returns 0, sign in once with 1.1.0 and once with the new version, and check again:

```sql
select count(*) from auth.users u left join auth.identities i on i.user_id = u.id
where u.raw_user_meta_data ?| array['name', 'full_name', 'picture', 'avatar_url']
   or i.identity_data ?| array['name', 'full_name', 'picture', 'avatar_url'];
```

If a sign-in fails after the migration, drop the three triggers named `email_only` first and look for the reason after.

Run `config push` only when `config.toml` changed, after `config diff`:

```sh
SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID=<client id> SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET=<client secret> npx supabase config push
```

**Never run `config push` without both variables, or it clears the Google credentials.**

## Delete an account

Somebody who asks for it is deleted under Authentication, Users. Their identity and sessions go with them. Entries of the audit log stay until they are deleted there.
