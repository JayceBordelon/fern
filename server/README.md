# Fern server

Fern's hosted store is a Supabase project with one Postgres schema, `fern`, and one Edge Function, `api`. People sign in with Google. Traces consent lets the API store sessions, events and task evaluations. Memory consent lets it sync lessons and preferences.

- `supabase/migrations` holds the schema: tables, row level security and the ingest functions.
- `supabase/functions/api` is the API. `validate.ts` lists every field it accepts.
- `supabase/tests` holds the pgTAP tests and `supabase/functions/tests` the API tests.

The `fern` schema is not exposed through the Data API, so the function is the only way in. It queries as the signed-in user, and row level security keeps every user to their own rows. Ownership always comes from `auth.uid()`, never from the request.

## API

Every route needs `Authorization: Bearer <access token>` from Supabase Auth. The base is `https://<project-ref>.supabase.co/functions/v1/api`.

| Route | What it does |
| --- | --- |
| `PUT /v1/consents/{memory\|traces}` | Grants a purpose under `{notice_version}`. |
| `DELETE /v1/consents/{memory\|traces}` | Revokes it. |
| `POST /v1/events` | Stores a gzip JSON batch `{batch_id, sessions, events}` (at most 500 sessions, 5000 events and 4 MiB unzipped). Needs traces consent. Idempotent. Over 60 batches a minute gets 429 with `Retry-After`. |
| `POST /v1/evaluations` | Stores a JSON array of 1 to 100 task evaluations (at most 128 KiB) in one transaction. Send the full row again with the same `id` to correct it. Returns `{upserted}`. Needs traces consent. |
| `GET /v1/routing-profile?days=N` | Returns `{profile}` for the last N days (default 90). Each row groups tasks by category, harness and model and reports `n`, `passes`, `pass_rate`, `avg_cost_usd` and `last_at`. Without traces consent the list is empty. |
| `GET /v1/memories?after=<revision>` | Up to 500 memories changed after a revision, oldest first, deleted ones included. Needs memory consent. |
| `PUT /v1/memories/{id}` | Creates a memory (no `base_revision`) or updates one (`base_revision` it was read at). A stale or taken revision gets 409 with the current memory. |
| `GET /v1/export` | Everything stored for the user, including evaluations after consent is revoked, as JSON. |
| `DELETE /v1/account` | Deletes the user and every row. |

Unknown fields, prompts, responses, file contents, paths, command arguments and secrets are refused. Events must fall within the last 30 days.

## Test locally

Needs Docker, Deno and Bun. Run every command from `server/`.

```sh
cd server
bunx supabase start
bunx supabase test db
bunx supabase functions serve
```

With `functions serve` running, in another terminal:

```sh
cd server
deno test --allow-net --allow-env --env-file=<(bunx supabase status -o env) supabase/functions/tests
```

`config.toml` reads the Google credentials from the environment, so set `SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID` and `SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET` to any value before `start` and `functions serve`. `supabase test db` runs the pgTAP file in `supabase/tests`, and `deno test` runs the API tests in `supabase/functions/tests` against the served function. Both pass on a clean stack. Deno writes an untracked `deno.lock` at the repo root, which stays uncommitted. Stop `functions serve` and then the stack with `bunx supabase stop` when done.

## Deploy

A release that changes `server/` deploys after its pull request merges. Once the Supabase project exists and is linked:

```sh
cd server
bunx supabase login
bunx supabase link <project-ref>
bunx supabase db push --remote
bunx supabase functions deploy api
```

Without `--remote`, `db push` targets the local stack. The function needs no secrets of its own: Supabase provides `SUPABASE_URL`, `SUPABASE_DB_URL`, the API keys and the JWKS.

Only when `config.toml` changed (the Google provider or the redirect URLs), also run `bunx supabase config diff` and then:

```sh
SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID=<client id> SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET=<client secret> bunx supabase config push
```

Never run `config push` without both variables, or it clears the Google credentials.

### Google sign-in

In the Google Cloud console:

1. Create a project, or pick one.
2. Under Google Auth Platform, set up branding (app name, support email) and audience (External). The scopes `openid`, `email` and `profile` are enough.
3. Under Clients, create an OAuth client of type Web application. Add `https://<project-ref>.supabase.co/auth/v1/callback` as an authorized redirect URI.
4. Copy the client id and secret into the `config push` above.

In the Supabase dashboard, under Authentication:

1. Sign In / Providers: check that Google is on after `config push`, and turn Email off so Google is the only way in.
2. URL Configuration: add `http://127.0.0.1:4319/auth/callback`, where the garden daemon takes Fern's desktop sign-in. `config.toml` lists it too, so `config push` keeps it.

## Access

Every row belongs to one user and only that user reads it. No role reads traces, memories or evaluations across users.

## Partitions

`fern.events` has one partition per UTC day. The API creates the days a batch needs. To lay down days ahead by hand:

```sql
select fern.ensure_event_partitions(current_date, current_date + 7);
```
