# Fern server

Fern stores account data in the Postgres schema `fern` and maintainer views in `fern_analytics`. The Supabase Edge Function `api` serves signed-in users. Routing optimization uses the consent key `traces` for task evaluations, failure steps and shared analysis. Personalization uses `memory` for lessons and preferences.

- `supabase/migrations` defines the tables, row level security and functions.
- `supabase/functions/api` is the API. `validate.ts` lists every field it accepts.
- `supabase/tests` holds the pgTAP tests and `supabase/functions/tests` the API tests.

Both schemas stay outside the Data API. The function queries as the signed-in user, and row level security keeps every user to their own rows. Ownership always comes from `auth.uid()`, never from the request.

## Tables

| Table | Columns |
| --- | --- |
| `fern.consents` | `user_id`, `purpose`, `notice_version`, `granted_at`, `revoked_at` |
| `fern.memories` | `user_id`, `id`, `name`, `kind`, `instruction`, `revision`, `updated_at`, `deleted_at` |
| `fern.evaluations` | `user_id`, `id`, `occurred_at`, `category`, `harness`, `model`, `effort`, `cost_usd`, `verdict`, `failure` |
| `fern.failures` | `user_id`, `evaluation_id`, `harness_version`, `steps`, `step_count`, `retry_count`, `created_at` |

A user has at most one active grant per purpose. Live memory names are unique per user. A memory write purges that user's tombstones older than 30 days. Each evaluation belongs to one task per user. The routing profile is computed on demand.

Each failed evaluation has one failure row keyed by owner and task. A correction to pass or deletion of the parent removes that row. Each upload purges traces created more than 180 days ago. This leaves the evaluation intact. The server counts stored steps and counts a retry when the next tool call repeats the same failed tool, ignoring intervening steps of other kinds.

## API

Every route needs `Authorization: Bearer <access token>` from Supabase Auth. The base is `https://<project-ref>.supabase.co/functions/v1/api`.

| Route | What it does |
| --- | --- |
| `PUT /v1/consents/{memory\|traces}` | Grants a purpose under `{notice_version}`. |
| `DELETE /v1/consents/{memory\|traces}` | Revokes it. |
| `POST /v1/evaluations` | Stores a JSON array of 1 to 100 evaluations and their failure traces (at most 512 KiB) in one transaction. Send the full row again with the same `id` to correct it. Returns `{upserted}`. Requires active `traces` consent under notice 3 or later. |
| `GET /v1/routing-profile?days=N` | Returns `{profile}` for the last N days (default 90). Each row groups tasks by category, harness and model and reports `n`, `passes`, `pass_rate`, `avg_cost_usd` and `last_at`. Without traces consent the list is empty. |
| `GET /v1/memories?after=<revision>` | Up to 500 memories changed after a revision, oldest first, deleted ones included. Needs memory consent. |
| `PUT /v1/memories/{id}` | Creates a memory (no `base_revision`) or updates one (`base_revision` it was read at). Needs memory consent. A stale revision or taken ID gets 409 with the current memory. A duplicate live name gets 409 with `name_conflict`. |
| `GET /v1/export` | Returns `consents`, `memories` and `evaluations` with retained `failure_trace` objects, including records after consent is revoked. Optional `?page=1` returns up to 100 of each kind. Increment the page until all three arrays are empty. |
| `DELETE /v1/account` | Deletes the user and every row. |

Send uncompressed JSON. Unknown fields are refused. IDs are lowercase UUIDs.

A memory write takes a file `name` of 1 to 200 characters without directory separators, `kind` (`lesson` or `preference`), `instruction` of 1 to 2,000 characters and a `deleted` boolean. To delete, send `deleted: true` with the current `base_revision`.

Each evaluation takes a distinct `id`, an RFC 3339 `occurred_at`, `category`, `harness` (`claude`, `codex` or `antigravity`), `model` and `verdict` (`pass` or `fail`). Category, model and optional `effort` are short identifiers. Optional `cost_usd` ranges from 0 to 999999.9999 with up to four decimal places. A failure requires one of `wrong_result`, `incomplete`, `broke_something`, `too_slow`, `too_costly` or `other` in `failure`. A pass has no failure reason. The profile averages known costs only.

### Failure steps

A failed evaluation may include `failure_trace` with an optional `harness_version` identifier and a required `steps` array. Omitting the trace stores an empty sequence. A pass cannot include a trace. The compact JSON array is limited to 4,096 bytes. The daemon keeps the latest complete steps in chronological order.

Each step is `[ms_from_start, kind, tool, outcome, error_code, input_tokens, output_tokens]`. Times and token counts are nonnegative integers. The daemon sends zero for unavailable token counts. A tool name, outcome or error code can be null. The following example records a failed tool call and a retry.

```json
{"harness_version":"0.178.0","steps":[[40,"tool","Read","failed","timeout",0,0],[80,"tool","Read","ok",null,0,0]]}
```

- Kinds are `session`, `usage`, `tool`, `compaction`, `clear`, `agent_start` and `agent_end`. Only a tool step may name a tool. Tool names start with a letter and contain up to 64 ASCII letters, digits, underscores or hyphens.
- Outcomes are `ok`, `failed` and `cancelled`. Only `failed` allows an error code. Codes are `permission_denied`, `missing_dependency`, `invalid_arguments`, `test_failed`, `rate_limited`, `context_exhausted`, `timeout`, `provider_error` and `unknown`.
- Never include prompts, replies, code, paths, arguments, output or free text.

## Maintainer analysis

The `fern_analyst` role has no login. Its only table grants are read access to evaluations and failures for the three views. It has schema usage on `fern_analytics` only. It cannot look up the source tables directly or read consents, memories or Auth. The views include only accounts with active Routing optimization consent under notice 3 or later. No view returns an account ID.

In the Supabase SQL editor, a role administrator can grant membership to an existing dedicated maintainer login. Replace `maintainer_login` with that role's name.

```sql
grant fern_analyst to maintainer_login;
```

In an editor session connected as that login, run the queries together. To use the SQL editor's default role, the administrator can grant membership to `postgres` and run the same block as that role.

```sql
begin;
set local role fern_analyst;
select * from fern_analytics.model_failures order by fails desc;
select * from fern_analytics.failure_modes order by count desc;
select * from fern_analytics.failure_patterns order by model, count desc;
commit;
```

- `model_failures` groups the last 90 days by category, harness and model. It reports task and failure counts, failure rate, average known cost, distinct user count and latest task time.
- `failure_modes` counts each retained failure once per distinct error code for its model, category and failure reason. Uncoded failures have a null code.
- `failure_patterns` groups ordered pairs of step kind and tool, ignoring timings, outcomes and tokens. It shows the ten most frequent sequences per model that occur at least twice. Both failure views include an example evaluation ID.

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
