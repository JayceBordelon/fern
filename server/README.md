# Fern server

Fern's hosted store is a Supabase project with one Postgres schema, `fern`, and one Edge Function, `api`. People sign in with Google. Routing optimization uses the consent key `traces` for task evaluations. Personalization uses `memory` for lessons and preferences. Garden telemetry stays local.

- `supabase/migrations` defines the tables, row level security and functions.
- `supabase/functions/api` is the API. `validate.ts` lists every field it accepts.
- `supabase/tests` holds the pgTAP tests and `supabase/functions/tests` the API tests.

The `fern` schema is not exposed through the Data API, so the function is the only way in. It queries as the signed-in user, and row level security keeps every user to their own rows. Ownership always comes from `auth.uid()`, never from the request.

## Tables

| Table | Columns |
| --- | --- |
| `fern.consents` | `user_id`, `purpose`, `notice_version`, `granted_at`, `revoked_at` |
| `fern.memories` | `user_id`, `id`, `name`, `kind`, `instruction`, `revision`, `updated_at`, `deleted_at` |
| `fern.evaluations` | `user_id`, `id`, `occurred_at`, `category`, `harness`, `model`, `effort`, `cost_usd`, `verdict`, `failure` |

A user has at most one active grant per purpose. Live memory names are unique per user. A memory write purges that user's tombstones older than 30 days. Each evaluation belongs to one task per user. The routing profile is computed on demand.

## API

Every route needs `Authorization: Bearer <access token>` from Supabase Auth. The base is `https://<project-ref>.supabase.co/functions/v1/api`.

| Route | What it does |
| --- | --- |
| `PUT /v1/consents/{memory\|traces}` | Grants a purpose under `{notice_version}`. |
| `DELETE /v1/consents/{memory\|traces}` | Revokes it. |
| `POST /v1/evaluations` | Stores a JSON array of 1 to 100 task evaluations (at most 128 KiB) in one transaction. Send the full row again with the same `id` to correct it. Returns `{upserted}`. Needs traces consent. |
| `GET /v1/routing-profile?days=N` | Returns `{profile}` for the last N days (default 90). Each row groups tasks by category, harness and model and reports `n`, `passes`, `pass_rate`, `avg_cost_usd` and `last_at`. Without traces consent the list is empty. |
| `GET /v1/memories?after=<revision>` | Up to 500 memories changed after a revision, oldest first, deleted ones included. Needs memory consent. |
| `PUT /v1/memories/{id}` | Creates a memory (no `base_revision`) or updates one (`base_revision` it was read at). Needs memory consent. A stale revision or taken ID gets 409 with the current memory. A duplicate live name gets 409 with `name_conflict`. |
| `GET /v1/export` | Returns `consents`, `memories` and `evaluations` as JSON, including records after consent is revoked. |
| `DELETE /v1/account` | Deletes the user and every row. |

Send uncompressed JSON. Unknown fields are refused. IDs are lowercase UUIDs.

A memory write takes a file `name` of 1 to 200 characters without directory separators, `kind` (`lesson` or `preference`), `instruction` of 1 to 2,000 characters and a `deleted` boolean. To delete, send `deleted: true` with the current `base_revision`.

Each evaluation takes a distinct `id`, an RFC 3339 `occurred_at`, `category`, `harness` (`claude`, `codex` or `antigravity`), `model` and `verdict` (`pass` or `fail`). Category, model and optional `effort` are short identifiers. Optional `cost_usd` ranges from 0 to 999999.9999 with up to four decimal places. A failure requires one of `wrong_result`, `incomplete`, `broke_something`, `too_slow`, `too_costly` or `other` in `failure`. A pass has no failure reason. The profile averages known costs only.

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

`config.toml` reads the Google credentials from the environment, so set `SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID` and `SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET` to any value before `start` and `functions serve`. `supabase test db` runs the pgTAP file in `supabase/tests`, and `deno test` runs the API tests in `supabase/functions/tests` against the served function. Deno writes an untracked `deno.lock` at the repo root, which stays uncommitted. Stop `functions serve` and then the stack with `bunx supabase stop` when done.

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
