# Testing a live deployment

*Last updated 9 December 2026.*

For an engineer who has just deployed the registry (API, worker, PostgreSQL, Redis) and needs to prove it works before real clients use it. Each step says what to run and what a pass looks like. Do them in order; stop at the first failure.

`$API` is the public base URL, for example `https://registry.example.com`.

## 0. What was already proven, and what only a live test can prove

Already proven before deployment (CI and a local Docker stack): parsing against recorded and live publisher pages, matching, lifecycle rules, auth, rate limits, job claiming, shutdown re-queue, and the full smoke script below against a local stack.

Only a live deployment can show: real TLS and DNS, production environment checks, your database's privileges and connection mode, the real AMFI feed, publisher behaviour from your server's IP, secrets handling, and alert delivery.

## 1. Pre-flight checklist (before the first start)

| Check | Pass |
| --- | --- |
| `APP_ENV=production` | Start-up fails if it is missing. |
| `DATABASE_URL` has `sslmode=require&sslaccept=strict` | Start-up fails without it. |
| `API_KEY_SECRET` is generated, 43+ characters, not a development value | Start-up fails otherwise. `openssl rand -base64 48` |
| `SCRAPER_CONTACT` is a real contact email | Worker start-up fails otherwise. Publishers see it in the User-Agent. |
| Database connection is **direct**, not a transaction-mode pooler (port 6432, PgBouncer, "pooler" hosts) | No `database_pooler_suspected` log line. Job exclusivity depends on session advisory locks. |
| The database role can run `CREATE EXTENSION pg_trgm` once, or the extension already exists | `prisma migrate deploy` succeeds. |
| `ENABLE_SWAGGER_AUTH=false` and `APP_ENV=production` | Step 3 confirms `/swagger/` and `/v1/auth/demo-token` are not served. |
| `TRUST_PROXY=1` when behind one reverse proxy | Failed-auth limiting then sees real client addresses. |
| `ALERT_WEBHOOK_URL` set to an https endpoint you watch | Step 9 confirms delivery. |
| Ports 80 and 443 reachable and `DOMAIN` resolving, if using the bundled proxy | `docker compose -f compose.yaml -f compose.proxy.yaml up -d --wait` |

Start the stack and read the first logs:

```sh
docker compose -f compose.yaml -f compose.proxy.yaml up -d --build --wait
docker compose logs --tail 50 api worker
```

Pass: `api` logs `listening`; `worker` stays healthy (`docker compose ps` shows `healthy` for worker); no `Invalid environment variables` error.

## 2. Create credentials

```sh
docker compose exec -T api node scripts/create-admin.ts     # prints {"keyId":"...","token":"mfk_..."}
```

Keep the admin token in a secret store. Then create a **read** client for the smoke test (do not use the admin key for reads):

```sh
curl -sS -X POST $API/v1/admin/clients -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"name":"smoke-reader","scope":"read","rateLimit":600}'
```

Pass: `201` with `client`, `keyId`, `token`. Save the token as `READ_TOKEN`.

## 3. Run the automated smoke test

```sh
BASE_URL=$API READ_TOKEN=$READ_TOKEN ADMIN_TOKEN=$ADMIN_TOKEN EXPECT_ENV=production \
  node scripts/smoke-live.mjs
```

It runs about 26 black-box checks: health and readiness, security headers, request IDs, 401 and 403 handling, that the demo-token and Swagger routes are **not** exposed in production, scheme search and paging limits, search latency, scheme and document reads, change-feed cursors, ingestion freshness, error handling, and (with an admin token) job queueing end to end.

Pass: exit code 0 and `0 failed`. Warnings are explained below:

| Result | Meaning and action |
| --- | --- |
| `FAIL ... demo-token/Swagger are NOT exposed` | The deployment is running with `APP_ENV=development` or `ENABLE_SWAGGER_AUTH=true`. Fix before going live. |
| `FAIL GET /v1/amcs ... no AMCs` | The seed did not run. `docker compose run --rm setup`. |
| `FAIL search ... no match` | Set `SEARCH_TERM` to a name that exists in your data. |
| `WARN search latency p95 ... exceeds 150 ms` | The documented search target is unmet on your data. See step 8. |
| `WARN ingestion freshness: stale ...` | Expected on a brand-new deployment until step 4 has run. |
| `FAIL admin: queue 'lifecycle' ... did not finish` | The worker is down, or it is working through an earlier queued job. Jobs run one at a time. Raise `JOB_TIMEOUT_S` or check `docker compose logs worker`. |

## 4. Load real data (first ingestion)

The worker queues the day's slots on start-up, so many jobs run by themselves. To control the order and watch each one, queue them as admin and wait for each to finish (they run one at a time):

```sh
for job in ppfas-factsheets 360-factsheets ppfas-offers ppfas-addenda sebi-drafts; do
  curl -sS -X POST $API/v1/admin/jobs/$job/run -H "authorization: Bearer $ADMIN_TOKEN"; echo
done
curl -sS "$API/v1/admin/job-runs?limit=10" -H "authorization: Bearer $ADMIN_TOKEN"
```

Pass for each run: `status` becomes `SUCCEEDED` or `PARTIAL`. `PARTIAL` means some items need review (normal for FMP/series drafts). `FAILED` shows its cause in `error`: check `docker compose logs worker`.

Reference numbers seen on 9 Dec 2026 from a developer machine: PPFAS factsheets about 53 editions, 360 ONE about 133, PPFAS offers about 15, SEBI drafts about 23 found with a handful needing review. Your numbers will drift; a result of **0** found for a source is a failure.

Optional, with AMFI enabled (`ENABLE_AMFI=true`), run `amfi-master` and confirm:

```sh
curl -sS -X POST $API/v1/admin/jobs/amfi-master/run -H "authorization: Bearer $ADMIN_TOKEN"
docker compose logs worker | grep amfi_feed_parsed
```

Pass: an `amfi_feed_parsed` line shows thousands of `rows` and small counts for `skippedNavRows`, `duplicateNavCodes`, `invalidIsins`; the job ends `SUCCEEDED` or `PARTIAL`. A failure here is how you learn the live AMFI layout differs from the fixtures, so read the `error` field. If the feed is legitimately more than 20% smaller than before, set `AMFI_ALLOW_SHRINK=true` for one run only.

## 5. Verify the stored data

```sh
docker compose exec -T api node scripts/verify-data.ts      # replays captured pages against stored links
curl -sS $API/v1/status -H "authorization: Bearer $READ_TOKEN"
```

Pass: `verify-data` reports no mismatches; every job in `/v1/status` has `stale: false`.

Spot checks a person should do once:

1. `GET $API/v1/amcs` and open one factsheet `url` and one SAI `url` in a browser. They must download a PDF.
2. `GET $API/v1/schemes/search?q=<a scheme you know>`; open the returned scheme and confirm name, status and plans.
3. `GET $API/v1/plans/lookup?isin=<a known ISIN>` returns that plan's scheme (needs AMFI data).
4. Documents with `"linkOnly": true` (PPFAS PDFs) will stay `UNVERIFIED`: this is by policy, not a fault.
5. After the first AMFI sync, list AMCs: there should be one record per brand (the sync folds duplicates and logs `amc_duplicate_merged` / `scheme_duplicate_merged`). Remaining `segregated_parent_required` and `amfi_isin_conflict` reviews are genuine data questions.
6. Review queue: `GET $API/v1/admin/reviews?limit=50` and clear the obvious items. New AMC or scheme? Add it with `POST /v1/admin/amcs` or `/v1/admin/schemes`; the matching review closes itself on the next job run.

## 6. Failure drills (do these once, in a maintenance window)

| Drill | How | Pass |
| --- | --- | --- |
| Worker crash mid-job | Queue `sebi-drafts`, then `docker compose restart worker` after 10 s. | Run returns to `QUEUED` with the same `attempts`, then completes. Log shows `job_requeued_on_shutdown`. |
| Wedged worker detection | `docker compose pause worker`, wait 3 minutes, `docker compose ps`. | Worker shows `unhealthy`. Unpause afterwards. |
| Database outage | `docker compose stop db` for 30 s, then start it. | `/readyz` returns 503 during the outage and 200 after; API recovers without a restart; no corrupt job rows. |
| Redis outage | `docker compose stop redis`. | Reads and search still work (search just uncached). Log shows `search_cache_unavailable`. |
| Revoke a key | `POST /v1/admin/keys/{keyId}/revoke`, then call with that token. | Immediately `401`. |
| Rotate a key | `POST /v1/admin/keys/{keyId}/rotate`. | New token works at once; old token works for up to 15 minutes, then `401`. |
| Rotate `API_KEY_SECRET` | Set the new value, put the old one in `API_KEY_SECRET_PREVIOUS`, restart API. | Old keys still authenticate. Re-issue keys, then remove the previous secret. |
| Rate limit | Hammer one read key past its limit. | `429` with `Retry-After`. Other clients unaffected. |
| Auth flood | Send 40 requests with bad tokens from one address. | `429` after about 30 failures, before any database lookup. Valid keys from that address are also refused for up to a minute: a burst of 429s right after 401s usually means a misconfigured client; fix its token and wait 60 s. |
| Busy writes | Queue `link-health` and POST an admin write while it runs. | Write completes, or returns `503` with `Retry-After` within about 10 s. It never hangs. |

## 7. Alerting

Force a stale-source condition and confirm the alert arrives:

```sh
# stop the worker for longer than the smallest freshness window (24 h for sebi-drafts), or in a test environment
# temporarily set JOB_SCHEDULE to a job that never runs and wait one hour for the check.
docker compose logs worker | grep source_stale
```

Pass: a `source_stale` log line, and a message at `ALERT_WEBHOOK_URL`. If nothing arrives, check the URL is https and reachable from the worker (`alert_delivery_failed` is logged).

## 8. Performance

```sh
node --env-file-if-exists=.env scripts/benchmark.ts   # method and earlier results: docs/load-test-10000.md
```

Reference on 3,822 real schemes, one API process, uncached: sequential p95 about 85 ms; 20 concurrent clients p95 about 230 ms (about 140 req/s). Search is steered to the trigram indexes, so cost no longer grows with the catalogue. If you miss the target under load, keep Redis on (5 s cache), add API replicas, and avoid enlarging the DB pool (it made things worse in testing). The smoke script reports a 20-request p95 as a quick signal only.

## 9. Go-live acceptance checklist

- [ ] `scripts/smoke-live.mjs` passes with `EXPECT_ENV=production` (0 failed).
- [ ] All five source jobs have run once and none returned 0 items.
- [ ] `/v1/status` shows no stale job; the worker is `healthy`.
- [ ] A person opened real PDFs from the API (step 5).
- [ ] Drills in step 6 pass, at least worker crash, database outage and key revoke.
- [ ] An alert reached the webhook (step 7).
- [ ] Admin key stored in a secret manager; per-client read keys issued; no demo token in use.
- [ ] Backups of PostgreSQL configured and a restore tested.
- [ ] Reverse proxy terminates TLS and the API port is not public.

## 10. Day-two operations

| Task | How |
| --- | --- |
| Watch freshness | `GET /v1/status` (stale jobs), `GET /v1/admin/job-metrics` (7-day outcomes). |
| Work the review queue | `GET /v1/admin/reviews`, then `POST /v1/admin/reviews/{id}` (`dismiss` or `link`). Items close themselves when the cause is fixed. |
| New AMC or scheme | `POST /v1/admin/amcs`, `POST /v1/admin/schemes`. |
| AMC rebrand or acquisition | `POST /v1/admin/amcs/{id}/merge` with `intoId`, or add a name via `/aliases`. |
| Source stops parsing | The job fails closed with an error, and the old data keeps being served. Update the adapter and add the captured page as a fixture. |
| Roll back | Redeploy the previous image. Migrations are additive; do not roll back the database without a backup. |
| Retention | Tune `RETAIN_*_DAYS`. Defaults prune job runs (90 d), resolved reviews (180 d), change log (365 d), unreferenced source pages (90 d). |

## Known limits to tell stakeholders

- PPFAS document links cannot be verified automatically (publisher policy); they are served as stored.
- Only one background job runs at a time across all workers, so a long link-health pass delays later jobs.
- The SEBI listing is read from its first page only (25 of 28 records today). The job reports `sebi_listing_truncated` and a `sebi_listing_incomplete` review so this is visible, but page 2 is not read.
- Search misses 150 ms p95 under 20-way uncached load on development hardware; single-client latency is well inside it.
