# Fern server

Fern stores hosted account data in two Postgres tables inside the `fern` schema. The Supabase Edge Function `api` serves signed-in users.

- `supabase/migrations` defines the tables, check constraints, row level security and purge function.
- `supabase/functions/api` is the HTTP API. All domain and shape validation lives once in Postgres constraints, and check violations map to 400.
- `supabase/tests` holds the pgTAP tests and `supabase/functions/tests` holds the API tests.

The `fern` schema stays outside the Data API. Every query runs as the signed-in user under row level security, and ownership always comes from `auth.uid()`, never from the request.

## Tables

| Table | Columns |
| --- | --- |
| `fern.preferences` | `user_id`, `document`, `updated_at` |
| `fern.failures` | `id`, `user_id`, `occurred_at`, `harness`, `harness_version`, `model`, `effort`, `role`, `size`, `task`, `task_type`, `prompt`, `doing`, `blame`, `detected_by`, `kind`, `explanation`, `quota_reset_at`, `repo`, `base_sha`, `head_sha`, `output` |

`fern.preferences` holds one row per user. `document` is the user's `preferences.json`: `{version: 2, harness, model, share_failures}`. A check constraint enforces version `2`, a boolean `share_failures`, a supported harness and non-empty model together or neither, and no unknown keys. Updating a row refreshes `updated_at`.

`fern.failures` holds failure reports indexed by `(user_id, occurred_at desc)` with no derived columns.

- `task` holds the worker title. `task_type` drives routing independently of the chosen role.
- `prompt` stores the gzipped brief as `bytea`.
- `doing` is a JSON array of recent steps.
- `blame` is `worker` or `orchestrator`.
- `detected_by` is `follow_up`, `retry`, `worker_failed` or `user`.
- `quota_reset_at` records the reported reset for a harness quota error.
- `kind` is `wrong_result`, `incomplete`, `broke_something`, `too_slow` or `too_costly`.
- Every row carries either `repo` work or `output` bytes, never both and never neither. Repo work requires a non-empty `repo` plus `base_sha` and `head_sha` as 40 lowercase hex characters. Non-repo work requires `output` as gzipped bytes of at most 65,536 bytes and leaves `base_sha` and `head_sha` null.

## API

Every route needs `Authorization: Bearer <access token>` from Supabase Auth. The base URL is `https://<project-ref>.supabase.co/functions/v1/api`. Send uncompressed JSON. Unknown fields and unknown query parameters are refused.

| Route | What it does |
| --- | --- |
| `GET /v1/preferences` | Returns `{document, updated_at}` for the signed-in user, or 404 if none is stored. |
| `PUT /v1/preferences` | Stores or replaces `preferences.json` and returns `{document, updated_at}`. |
| `POST /v1/failures` | Accepts one failure object or a JSON array of 1 to 100 failures, skips duplicate IDs, purges failures older than 180 days, and returns 202 with `{accepted}`. Encodes `prompt` and `output` as base64 strings. Requires `share_failures: true` in `fern.preferences`, otherwise returns 403. |
| `GET /v1/failures?since=ISO` | Returns `{failures}` for the signed-in user, newest first, without `prompt` and `output` bytes, for the router. Optional `since` filters `occurred_at >= since`. |
| `GET /v1/export` | Returns `{preferences, failures}` for the signed-in user with `prompt` and `output` encoded as single-line base64. Optional `?page=1` returns up to 100 failures per page. |
| `DELETE /v1/account` | Deletes the auth user and cascades every row in both tables. |

## Privacy

- Row level security limits every user to reading and deleting only their own rows in both tables and writing only their own preferences.
- Failure uploads are opt-in. Postgres RLS blocks inserts into `fern.failures` unless the user's `fern.preferences.document->>'share_failures'` is `'true'`.
- Turning `share_failures` off immediately blocks new failure inserts while letting the user read, export or delete rows already stored.
- `fern.purge_old_failures()` deletes failures with `occurred_at` older than 180 days and runs on every `POST /v1/failures`.
- `GET /v1/export` returns everything stored for the account without `user_id`, and `DELETE /v1/account` deletes the user and cascades both tables.

## Test locally

Needs Docker, Deno and Bun. Run every command from `server/`.

```sh
cd server
export SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID=local
export SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET=local
bunx supabase start
bunx supabase db reset
bunx supabase test db
bunx supabase functions serve
```

With `functions serve` running, in another terminal:

```sh
cd server
deno test --allow-net --allow-env --env-file=<(bunx supabase status -o env) supabase/functions/tests
```

`config.toml` reads the Google credentials from the environment, so set both variables to any value before `start` and `functions serve`. `supabase test db` runs the pgTAP suite in `supabase/tests`, and `deno test` runs the validation and API tests in `supabase/functions/tests` against the served function. Deno writes an untracked `deno.lock` at the repo root, which stays uncommitted. Stop `functions serve` and then the stack with `bunx supabase stop` when done.

## Deploy

A release that changes `server/` deploys after its pull request merges. Once the Supabase project exists and is linked:

```sh
cd server
bunx supabase login
bunx supabase link <project-ref>
bunx supabase db push --remote
bunx supabase functions deploy api
```

Without `--remote`, `db push` targets the local stack. The function needs no secrets of its own because Supabase provides `SUPABASE_URL`, `SUPABASE_DB_URL`, the API keys and the JWKS.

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
