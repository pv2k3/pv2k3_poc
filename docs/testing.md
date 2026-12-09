# Manual API and Docker testing guide

*Last updated 9 December 2026 (section 8 added).*

Run these steps from the repo root in a new PowerShell window. This guide uses separate Compose project names so tests do not change the regular registry database.

## 1. Start a disposable registry

```powershell
$env:PORT = '13083'
$env:JOB_SCHEDULE = '{}'
$env:ENABLE_AMFI = 'false'
docker compose -p registry-manual up --build -d --wait
docker compose -p registry-manual ps -a
```

Expect `api`, `worker`, `db` and `redis` to be running. `setup` should exit with code 0 after applying migrations and loading the seed. PostgreSQL keeps registry records and job outcomes. Redis only caches search responses. The worker uses PostgreSQL for its queue and can process manual jobs while the schedule is empty.

| Access | Address |
| --- | --- |
| Local Swagger | [http://127.0.0.1:13083/swagger/](http://127.0.0.1:13083/swagger/) |
| Liveness | [http://127.0.0.1:13083/healthz](http://127.0.0.1:13083/healthz) |
| Database readiness | [http://127.0.0.1:13083/readyz](http://127.0.0.1:13083/readyz) |
| Postman `base_url` | `http://127.0.0.1:13083` in your local environment |

If startup fails, check `docker compose -p registry-manual logs setup db api`. Use a different `PORT` if 13083 is occupied, and change the URLs and Postman variable accordingly.

## 2. Authorize in Swagger or Postman

For a complete automated run of every route, use the tested collection described in [section 8](#8-run-the-full-postman-collection-with-newman). The steps below use the earlier scenario collection and Swagger for manual exploration.

**Swagger**

0. On any server, including production, you can log in instead of using the demo token: create an account with `npm run create-user -- you@example.com "a-long-password" user` (or `admin`), then call `POST /v1/auth/login` with `{"email","password","role"}` and use the returned token.
1. Open Swagger from the table. Expand **POST /v1/auth/demo-token** and click **Try it out**.
2. Leave the JSON body as `{}` and click **Execute**. Expect `201` with `token` and `expiresAt`.
3. Click **Authorize**, paste the token alone, click **Authorize** again, and close the dialog.
4. For each route below, expand it, click **Try it out**, enter the listed values, and click **Execute**. The demo token expires after one hour. Issue another token if needed.

**Postman**

1. Choose **Import → Files** in Postman and select `docs/postman/mf-document-registry.postman_collection.json` from your local checkout. If you opened the [collection on GitHub](mf-document-registry.postman_collection.json), download the raw JSON file first. Set `base_url` locally to the port above in your active environment or the collection's local variables.
2. Send requests individually in **Read API**, starting at the top. The collection issues a token and saves `scheme_id`, `ppfas_amc_id`, and `change_cursor` from real responses. Leave these out of the environment so empty overrides do not mask the collection values.
3. The published JSON contains no tokens. For admin requests, set `admin_token` locally in Postman as described below.

### Postman task order

1. Run **Read API** in order to issue a token and fill in the baseline IDs and cursor.
2. Run **Search and filters** to try one example at a time, then **Browse documents**. Under **Browse documents**, send the scheme lookup before the scheme details or history requests. An empty filtered page means the local data has no matching documents or schemes.
3. Generate and set `admin_token`, then use **Admin API** for the lifecycle smoke job, run results, metrics, open reviews and disposable key rotation. The rotation requests use IDs and tokens from earlier requests in that folder.
4. Use **Manual scraper jobs** or **Maintenance and AMFI jobs** to send one job at a time. Check its ID in **List recent job runs** before retrying.
5. On a disposable database, use **Admin writes - disposable database** for document registration, date-only lifecycle changes, and review decisions. Use **Lifecycle transitions - disposable database** only with scheme IDs in the documented starting states.

Avoid running every folder together. The live-job folders send publisher requests and the admin write folders change records.

## 3. Test the read routes

Run the routes in this order. To check the auth boundary, send `GET /v1/amcs` with no token once and expect `401`. In Postman, **Reject an unauthenticated read** already has auth disabled.

| Path | Input to try | Expected |
| --- | --- | --- |
| `GET /healthz` | None | `200` with `status: ok`. |
| `GET /readyz` | None | `200` with `status: ready`. |
| `POST /v1/auth/demo-token` | `{}` | `201` and a one-hour read token. |
| `GET /v1/schemes/search` | `q=Axis Long Term Equity`, `page=1`, `limit=10` | `200` and a result for **Axis ELSS Tax Saver Fund**. Save its `id` as the scheme ID. Try `q=ICICI Prudential Bluechip Fund` to check another alias. |
| `GET /v1/schemes/{id}` | Scheme ID from search | `200` with the same ID, aliases, plans, status history and document groups. |
| `GET /v1/schemes/{id}/documents` | Same ID, `page=1`, `limit=10`. For a type-filter check, set `type=SID`. | `200` with `items` and `hasMore`. A fresh seed can have empty document history. |
| `GET /v1/amcs` | None | `200`. Find PPFAS and 360 ONE. Copy the PPFAS `id` for the manual document example. Factsheets appear after ingestion. |
| `GET /v1/changes` | `limit=10`, then repeat with `cursor` set to the returned `nextCursor` | `200`. The second request returns changes after that cursor. |

To check authorization scope, send `GET /v1/admin/job-runs` while still using the read token. Expect `403`. Postman includes **Reject admin access with a read token**.

### Browse documents in Postman or Swagger

1. Start with the **Read API** folder to get a read token. Send **List AMCs and latest factsheets** to save `ppfas_amc_id`.
2. Open **Browse documents**. Send **All registry document versions** and check that the response includes `items`, `page`, and `hasMore`. Each item represents a stored version. Versions of the same document share `documentId`.
3. Send the saved filter requests, or enter the query parameters below in [Swagger](http://127.0.0.1:13083/swagger/) after authorizing:

   | Browse request | Route and sample filters | What to check |
   | --- | --- | --- |
   | All KIM, SID, SAI, factsheet or addendum versions | `GET /v1/documents?type=KIM`. Switch `type` to `SID`, `SAI`, `FACTSHEET`, or `ADDENDUM`. | All returned items have the selected `type`. |
   | Draft SIDs only | `GET /v1/documents?type=SID&draft=true` | Each returned SID has `draft: true`. |
   | Final SIDs only | `GET /v1/documents?type=SID&draft=false` | Each returned SID has `draft: false`. |
   | PPFAS versions | `GET /v1/documents?amc=PPFAS_AMC_ID` | Items belong to PPFAS. Copy the ID from `GET /v1/amcs` in Swagger. |

4. Send **Find Parag Parikh Flexi Cap Fund**, then **Show current documents for the selected scheme**. In Swagger search the same fund with `GET /v1/schemes/search` and use its ID in `GET /v1/schemes/{id}`. Check the current document groups. Drafts are grouped separately.
5. Send **Show all document history for the selected scheme** followed by **Show KIM history**, **Show SID history**, and **Show SAI history** for that scheme. These use `GET /v1/schemes/{id}/documents` with no type for all linked documents, or `type=KIM`, `type=SID`, or `type=SAI`. Shared SAI and its linked addenda also appear in scheme history.
6. Send **Show AMC factsheets and shared SAI**, which uses `GET /v1/amcs`. This returns current AMC-level groups and the latest factsheet editions. Use the registry-wide `type=FACTSHEET` filter to browse older versions.

Start with `page=1&limit=20`. If `hasMore` is true, increment `page` with the same filters. The maximum `limit` is 50. Open a returned `url` directly in a browser to read the publisher PDF. A missing URL on a version marked `BROKEN` is expected. Run the [worker ingestion steps](#5-run-ingestion-manually) if your disposable database has no documents yet.

## 4. Test the admin routes

Create an admin key for this disposable registry:

```powershell
docker compose -p registry-manual exec -T api npm run create-admin
```

In Swagger click **Authorize**, log out of the earlier read authorization, then authorize with the admin token. In Postman set the local `admin_token` environment variable and use **Admin API**.

| Path | Input to try | Expected |
| --- | --- | --- |
| `POST /v1/admin/jobs/{name}/run` | `name=lifecycle`; leave the body empty | `202`. Save the returned run ID. |
| `GET /v1/admin/job-runs` | `limit=20` | `200`. Find that run ID. Refresh until it reaches `SUCCEEDED`. |
| `GET /v1/admin/job-metrics` | None | `200` with a seven-day metrics window and grouped counts. |
| `GET /v1/admin/reviews` | `limit=20` | `200` with unresolved reviews. It can return an empty list before ingestion. |
| `POST /v1/admin/clients` | `{"name":"swagger-test-reader","scope":"read","rateLimit":60}` | `201` with `keyId` and `token`. Use a new name on each run. |
| `POST /v1/admin/keys/{id}/{action}` | Disposable reader's `keyId`, `action=rotate` | `200` with a new token, new key ID and the old key's expiration time. Test the replacement on `GET /v1/amcs`. |
| `POST /v1/admin/keys/{id}/{action}` | Same old key ID, `action=revoke` | `200`. Using the old token now returns `401`. Revoke the replacement when finished. |

### Admin writes on the disposable database

In Postman send these requests individually in **Admin writes - disposable database**. The preceding **Read API** requests fill in the scheme and PPFAS AMC IDs. For Swagger, replace the placeholders with IDs from your own responses.

| Saved request | Prerequisite and result |
| --- | --- |
| Record a PPFAS factsheet link | Run **List AMCs and latest factsheets** to set `ppfas_amc_id`. Expect `201` and check the AMC's factsheet group. |
| Record the Parag Parikh Flexi Cap SID or KIM | Run **Find Parag Parikh Flexi Cap Fund** to set `document_scheme_id`. Both requests include recorded official links and attach coverage to that scheme. The SID request also stores `recorded_sid_id`. |
| Record the shared PPFAS SAI, then Record an SAI addendum | The SAI response saves `recorded_sai_id` for the addendum's `baseId`. Both return `201`. |
| Record a reviewed SEBI draft SID | Send **Find the Axis Nifty Pharma SEBI draft** after ingestion to populate `draft_amc_id` and `draft_scheme_id`. Confirm the prefilled PDF and filing page match that scheme. Expect `201` with `draft: true`. |
| Record sample lifecycle dates | Uses the seeded scheme ID from **Read API**. Expect `200` with the sample dates. |
| Link a reviewed SID to its scheme | Record the Parag Parikh SID first. Select a separate verified open review and set `review_id`. Expect `204`. The link and dismiss requests each resolve their review, so use different review IDs. |
| Load another open review for dismissal, then Dismiss an open review | Refresh the list after linking a review. Select a different disposable review, then expect `204` from the dismiss request. |

**Record document metadata** with `POST /v1/admin/documents`. This records the official PPFAS factsheet link and its evidence URL without downloading the PDF. Expect `201`, then call `GET /v1/amcs` to see the factsheet.

```json
{
  "amcId": "REPLACE_WITH_PPFAS_AMC_ID",
  "type": "FACTSHEET",
  "title": "PPFAS October 2026 factsheet",
  "url": "https://amc.ppfas.com/downloads/factsheet/2026/ppfas-mf-factsheet-for-October-2026.pdf?20112026",
  "evidenceUrl": "https://amc.ppfas.com/downloads/factsheet/",
  "period": "2026-10-01",
  "variant": "consolidated"
}
```

**Record sample lifecycle dates** with `POST /v1/admin/schemes/{id}/lifecycle`, using the seeded scheme ID. These dates and sample evidence are test inputs for the disposable database. The request records dates without changing the status. Expect `200` with the dates in the result.

```json
{
  "effective": "2026-12-01",
  "nfoOpen": "2026-12-07",
  "nfoClose": "2026-12-18",
  "evidenceUrl": "https://example.com/local-demo-nfo-notice"
}
```

**Resolve a disposable review** with `POST /v1/admin/reviews/{id}` and `{"decision":"dismiss"}`. Run a source job that yields reviews first, such as `ppfas-addenda`, or insert a synthetic review without contacting a publisher:

```powershell
@'
INSERT INTO "ReviewItem" (id, fingerprint, payload, reason)
VALUES (gen_random_uuid(), 'manual-demo-review', '{}'::jsonb, 'manual_api_test')
ON CONFLICT (fingerprint) DO UPDATE SET "resolvedAt" = NULL;
'@ | docker compose -p registry-manual exec -T db psql -v ON_ERROR_STOP=1 -U registry -d registry
```

Use an open review ID from `GET /v1/admin/reviews`. If you inserted the synthetic review, select the item with `reason: manual_api_test`. The Postman review list saves the first open ID, or you can select another one. Expect `204`, then confirm the ID is absent from the open list. Sending the same dismissal again returns `404`.

### Test lifecycle transitions

The **Lifecycle transitions - disposable database** folder sets sample dates relative to today in IST. Set `lifecycle_scheme_id` to a disposable scheme ID that has the starting status listed below. For a merger set `lifecycle_successor_id` to a distinct scheme ID in an eligible state. Every successful request returns `200` with the target status. The evidence URLs in this folder are synthetic.

| Request | Starting status | Expected status |
| --- | --- | --- |
| Confirm draft withdrawal | `DRAFT_FILED` | `WITHDRAWN` |
| Open an NFO with verified dates | `DRAFT_FILED` or `WITHDRAWN` | `NFO_OPEN` |
| Close an NFO after its end date | `NFO_OPEN` | `NFO_CLOSED` |
| Activate a scheme using recent NAV evidence | `INACTIVE`, `DRAFT_FILED`, `WITHDRAWN`, `NFO_OPEN`, or `NFO_CLOSED` | `ACTIVE` |
| Record a verified merger | `ACTIVE` or `INACTIVE` | `MERGED` |
| Record a trustee wind-up | `ACTIVE` or `INACTIVE` | `WOUND_UP` |
| Record maturity after the maturity date | `ACTIVE`, `INACTIVE`, or `NFO_CLOSED` | `MATURED` |

You can rehearse withdrawal → open → close → activate on one disposable draft. Use different schemes for terminal transitions. After a merger, set `lookup_scheme_id` to the merged scheme and send **Follow a scheme merger successor** in **Browse documents**.

If the disposable stack has only the original seed, add synthetic schemes for these tests:

```powershell
@'
INSERT INTO "Scheme" (id, "amcId", name, status, "updatedAt")
SELECT gen_random_uuid(), a.id, sample.name, sample.status::"SchemeStatus", now()
FROM "Amc" a
CROSS JOIN (VALUES
  ('Local lifecycle draft', 'DRAFT_FILED'),
  ('Local merger example', 'INACTIVE'),
  ('Local wind-up example', 'INACTIVE'),
  ('Local maturity example', 'INACTIVE')
) AS sample(name,status)
WHERE a."sourceKey" = 'axis'
  AND NOT EXISTS (
    SELECT 1 FROM "Scheme" s WHERE s."amcId" = a.id AND s.name = sample.name
  );
'@ | docker compose -p registry-manual exec -T db psql -v ON_ERROR_STOP=1 -U registry -d registry
```

Search for each synthetic scheme by name and copy its ID into `lifecycle_scheme_id` before the corresponding request. For the merger example, use the seeded **Axis Nifty 50 Index Fund** as `lifecycle_successor_id`. The insert keeps existing test rows, so use a fresh disposable volume if you want to repeat a terminal transition from its original state.

## 5. Run ingestion manually

In Postman, set `admin_token` and open **Manual scraper jobs**. Send the job you want, such as **Queue PPFAS factsheets**. In Swagger, authorize as admin and use `POST /v1/admin/jobs/{name}/run` with `name=ppfas-factsheets` and an empty body. Both return `202` with the job ID. Send **List recent job runs** until that ID has a terminal status. Keep the worker running and send the requests individually because the scraper jobs contact live publishers.

**Maintenance and AMFI jobs** has separate lifecycle, link-health and weekly link-health requests. The lifecycle job needs no publisher access. Both link-health jobs can enqueue batches and make live requests. **Verify AMFI is disabled** expects `409` on the default stack. If you have permission to use the live AMFI feed, enable it before sending **Queue AMFI master sync when enabled**.

For a quick worker check from Docker:

```powershell
docker compose -p registry-manual exec -T api npm run worker:queue -- lifecycle
docker compose -p registry-manual logs --tail 30 worker
```

Find the printed run ID in a `job_finished` log. For live publisher ingestion, queue the following jobs and inspect job runs or follow worker logs:

```powershell
docker compose -p registry-manual exec -T api npm run worker:queue -- sebi-drafts ppfas-factsheets 360-factsheets ppfas-offers ppfas-addenda
docker compose -p registry-manual logs -f worker
```

The five jobs run in order under the worker lock. `PARTIAL` means review or individual failures are recorded alongside any successful items. After the factsheet jobs finish, call `GET /v1/amcs` and check `documents.FACTSHEET` for PPFAS and 360 ONE. For a replay of stored evidence without fresh publisher requests:

```powershell
docker compose -p registry-manual exec -T api node scripts/verify-data.ts
```

## 6. Demonstrate manual and automatic scaling

Use a second PowerShell window so the manual stack can stay on port 13083. Run these commands from the repo root. The scaling demo uses its own data volume and port.

```powershell
$env:PORT = '13082'
$env:JOB_SCHEDULE = '{}'
docker compose -p registry-scale -f compose.yaml -f compose.scale.yaml up --build -d --wait --scale api=1
```

Open [Swagger through HAProxy](http://127.0.0.1:13082/swagger/) or change the Postman `base_url` to `http://127.0.0.1:13082`. Get a new token for this stack. HAProxy listens on the host port. API replicas listen on Docker's internal network and share the same PostgreSQL and Redis.

**First verify fixed replicas.**

```powershell
docker compose -p registry-scale -f compose.yaml -f compose.scale.yaml up -d --wait --scale api=2
1..8 | ForEach-Object {
  (Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:13082/readyz').Headers['X-Registry-Replica']
}
```

Expect two replica labels as HAProxy discovers both backends. If you see one immediately after startup, wait a few seconds and retry. Send an authenticated scheme search through the proxy to test the shared database and auth.

**Then verify automatic scaling.** Return to one replica and start the controller in that window. The short thresholds below are for demonstration.

```powershell
docker compose -p registry-scale -f compose.yaml -f compose.scale.yaml up -d --wait --scale api=1
& .\scripts\autoscale.ps1 -Project registry-scale -ScaleUpCpuPercent 15 -ScaleDownCpuPercent 5 -SampleSeconds 1 -ScaleUpSamples 2 -ScaleDownSamples 2 -CooldownSeconds 1
```

From another PowerShell window in the repo root, briefly exercise one API container's CPU:

```powershell
$env:PORT = '13082'
docker compose -p registry-scale -f compose.yaml -f compose.scale.yaml exec -d --index 1 api node -e 'for(let start=Date.now();Date.now()-start<35000;){}'
```

Observe the controller output. On the verified local run it grew to three replicas, then returned to one after the load stopped. This is a scaling smoke test. For a performance comparison use the same request mix for both replica counts and measure latency separately. Stop the controller with **Ctrl+C** before changing the replica count manually or shutting down.

## 7. Stop the manual stacks and run automated tests

Run each shutdown command in its corresponding PowerShell window:

```powershell
docker compose -p registry-scale -f compose.yaml -f compose.scale.yaml down
docker compose -p registry-manual down
```

These commands preserve the two project volumes. To reset a disposable project, append `--volumes` to its own shutdown command after confirming the project name. Do not use that flag if you need its saved data.

Run the fixture-based Docker suite separately:

```powershell
docker compose -p registry-test --profile test run --build --rm test
docker compose -p registry-test --profile test down
```

The test profile starts temporary PostgreSQL and applies migrations before running the offline and integration suites: 23 unit tests and 22 integration tests. It does not start the live worker or use either manual database. The HTTP-level Postman collection is a separate check, described in section 8.

## 8. Run the full Postman collection with Newman

The [tested collection](postman/mf-document-registry.postman_collection.json) calls every route and asserts on the responses: 126 requests in eight folders, generated by `scripts/build-postman.mjs`. Newman runs it from the command line, so it works in CI and against a deployed server as well as locally.

**1. Start a disposable registry** as in section 1 (port 13083), and make sure the worker is running: the job folder waits for it.

**2. Create keys.** An admin key, then a read key with a generous limit so the run is not throttled:

```powershell
$admin = (docker compose -p registry-manual exec -T api node scripts/create-admin.ts | Select-Object -Last 1 | ConvertFrom-Json).token
$read = (Invoke-RestMethod -Method Post http://127.0.0.1:13083/v1/admin/clients -Headers @{ Authorization = "Bearer $admin" } `
  -ContentType 'application/json' -Body '{"name":"newman-reader","scope":"read","rateLimit":5000}').token
```

**3. Run it.** `allowWrites=true` also runs the folders that create sample AMCs, schemes, documents and keys, which is why this guide uses a disposable database:

```powershell
npx newman run docs/postman/mf-document-registry.postman_collection.json `
  -e docs/postman/mf-document-registry.postman_environment.json `
  --env-var baseUrl=http://127.0.0.1:13083 --env-var readToken=$read --env-var adminToken=$admin `
  --env-var deployment=development --env-var allowWrites=true --env-var knownAmfiCode=100033
```

Drop `knownAmfiCode` if the database has no AMFI data (the plan-lookup success check is then skipped). Set `searchTerm` if your data has no `Axis` schemes.

**Expected results** (measured on the local stack with live AMFI data loaded):

| Run | Requests | Assertions | Failures |
| --- | --- | --- | --- |
| Development, `allowWrites=true` (all folders) | 127 | 331 | 0 |
| Development, writes off (the environment default) | 56 | 158 | 0 |
| Production mode, `deployment=production`, `docsEnabled=true`, writes off | 59 | 167 | 0 |
| Production mode, `docsEnabled=false`, writes off | 57 | 161 | 0 |

The count of requests is slightly above 123 because the job-status request repeats until the worker finishes the run. With writes off the database is unchanged (the AMC, scheme and client counts match before and after).

**What it proves, beyond the earlier sections:**

- No malformed or hostile input returns a 5xx: bad UUIDs, oversize and malformed bodies, parameter bounds, a NUL byte and SQL metacharacters all get a clean 4xx.
- The admin write rules hold: duplicate names and aliases, merges across AMCs, invalid lifecycle transitions and future dates, official-link validation (PDF, allowlisted host, SID with one scheme, a draft citing the SEBI filing page).
- Key handling works end to end: a new key reads, a rotated key overlaps, a revoked key is refused at once and the quota returns 429 with `Retry-After`.
- The documentation and demo-token behaviour matches the environment: in production the demo token is never issued (401 without a key) and Swagger is served only with `ENABLE_DOCS=true`.

**Against a deployed server,** use its address as `baseUrl`, set `deployment=production`, leave `allowWrites` at `false`, and also set `docsEnabled=true` only if the server runs with `ENABLE_DOCS=true`. For a broader post-deployment checklist see [live deployment testing](live-deployment-testing.md).

**Notes.** The quota check sends two requests in one minute and could rarely fail if the minute rolls over between them; re-run it. To change the collection, edit `scripts/build-postman.mjs`, run `node scripts/build-postman.mjs`, and commit both generated files. In the Postman app, import the collection and the environment, then set the three variables.
