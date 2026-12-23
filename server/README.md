# Fern server

Account data for signed-in users: the Supabase Edge Function `api` over two Postgres tables in the `fern` schema.

| Folder | Holds |
|---|---|
| `supabase/migrations` | Tables, constraints, row level security, the purge function and its daily job |
| `supabase/functions/api` | The HTTP API |
| `supabase/tests` | pgTAP tests |
| `supabase/functions/tests` | API tests |

- The `fern` schema stays out of the Data API. Every query runs as the signed-in user under row level security, and ownership comes from `auth.uid()`, never the request.
- Postgres constraints check every shape and value, once. A violation returns 400.

## API

The base URL is `https://<project-ref>.supabase.co/functions/v1/api`. Every route needs a Supabase Auth token in `Authorization: Bearer <access token>`.

| Route | Does |
|---|---|
| `GET /v1/preferences` | Returns `{document, updated_at}`, or 404 |
| `PUT /v1/preferences` | Stores `preferences.json` and returns `{document, updated_at}` |
| `POST /v1/failures` | Closed in this release: 403 `sharing_disabled` for every report the API can read. See [Privacy](#privacy) |
| `GET /v1/failures?since=ISO` | Returns `{failures}` for the router, newest first, without `prompt` and `output` |
| `GET /v1/export` | Returns `{preferences, failures}`. `?page=1` pages failures by 100 |
| `DELETE /v1/account` | Deletes the user and every row, 204 |

- Send uncompressed JSON. Unknown fields and query parameters are refused.
- A request that can't be read gets its own error first, also on the closed route: 401 without a valid token, 415 for another content type or a compressed body, 413 over the size limit and 400 for invalid JSON, fields or parameters.
- Preferences bodies are capped at 16 KiB and failure batches at 4 MiB.
- `prompt` and `output` travel as base64.

## Tables

### fern.preferences

One row per user: `user_id`, `document` and `updated_at`. `document` is `preferences.json`:

- `version` is 2 and `share_failures` a boolean.
- `harness` (`claude`, `codex` or `agy`) and a non-empty `model` come together or not at all.
- No other keys.

### fern.failures

| Columns | Hold |
|---|---|
| `id`, `user_id`, `occurred_at` | Identity and time |
| `harness`, `harness_version`, `model`, `effort`, `role`, `size` | The route that failed |
| `task`, `task_type` | Worker title, and the kind routing uses |
| `prompt` | Gzipped brief |
| `doing` | JSON array of recent steps |
| `blame` | `worker` or `orchestrator` |
| `detected_by` | `follow_up`, `retry`, `worker_failed` or `user` |
| `kind` | `wrong_result`, `incomplete`, `broke_something`, `too_slow` or `too_costly` |
| `explanation` | What went wrong |
| `quota_reset_at` | Reset time reported with a quota error |
| `repo`, `base_sha`, `head_sha` | For repo work: the repo and two 40-character lowercase hex commits |
| `output` | For other work: gzipped, up to 64 KiB |

Each row has either repo work or output, never both.

## Privacy

- Row level security lets users read and delete only their own rows and write only their own preferences.
- Nobody can add failures. `20261222130000_close_failures.sql` set the policy `share_insert` to `false` and deleted the stored ones. Released clients drop their queue on the 403.
- To accept failures again, add a migration that alters `share_insert`. The condition it had needs a user's `share_failures` to be `true`, and the tests put it back to cover the closed path. Deleted failures don't come back.
- A failure dated more than five minutes ahead is refused, so none outlives its 180 days.
- Failures older than 180 days are deleted in batches of 1,000 until none are left, daily at 03:17 UTC and after every accepted `POST /v1/failures`.
- The daily run is the pg_cron job `fern-purge-old-failures`. `20261222120000_purge_failures_daily.sql` schedules it by name, so applying it again keeps one job.
- `GET /v1/export` returns everything stored, without `user_id`.

## Test locally

Needs Docker, Deno and Bun.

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
deno test --config supabase/functions/api/deno.json --frozen --allow-net --allow-env --env-file=<(bunx supabase status -o env) supabase/functions/tests
```

- `config.toml` reads the Google credentials from the environment, so set both to any value before `start` and `functions serve`.
- Every import names an exact version, and `functions/api/deno.lock` holds what those packages need. `--frozen` fails instead of changing it.
- To change a version, edit `functions/api/deno.json` or the test import, then commit the lock file this writes:

```sh
deno cache --config supabase/functions/api/deno.json supabase/functions/api/index.ts supabase/functions/tests/*.ts
```

- Stop `functions serve`, then `bunx supabase stop`.

## Deploy

Maintainers deploy after merging a release that changes `server/`, once the project is linked:

```sh
cd server
bunx supabase login
bunx supabase link <project-ref>
bunx supabase db push --remote
bunx supabase functions deploy api
```

- Without `--remote`, `db push` targets the local stack.
- Keep Docker running for `functions deploy`. It bundles with `deno.lock`. Without Docker the CLI warns, uploads the sources without the lock file, and Supabase picks the versions that `deno.json` does not name.
- The function needs no secrets of its own: Supabase provides `SUPABASE_URL`, `SUPABASE_DB_URL`, the API keys and the JWKS.
- Only when `config.toml` changed (Google provider or redirect URLs), run `bunx supabase config diff`, then `config push`:

```sh
SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID=<client id> SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET=<client secret> bunx supabase config push
```

**Never run `config push` without both variables, or it clears the Google credentials.**

### Google sign-in

In the Google Cloud console:

1. Create a project, or pick one.
2. Under Google Auth Platform, set up branding (app name, support email) and audience (External). The scopes `openid`, `email` and `profile` are enough.
3. Under Clients, create a Web application OAuth client with the redirect URI `https://<project-ref>.supabase.co/auth/v1/callback`.
4. Copy the client ID and secret into the `config push` above.

In the Supabase dashboard, under Authentication:

1. Sign In / Providers: check Google is on after `config push`, and turn Email off so Google is the only way in.
2. URL Configuration: add `http://127.0.0.1:4319/auth/callback`, where the daemon takes sign-in. `config.toml` lists it too, so `config push` keeps it.
