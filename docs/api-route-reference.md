# MF Scheme Document Registry API reference

*Last updated 9 December 2026.*

The default local API is `http://127.0.0.1:3000`. Open [Swagger](http://127.0.0.1:3000/swagger/) to try the routes. If you use the disposable stack from the [testing guide](mf-document-registry/docs/testing.md), use port `13083`.

- **Bearer** means `Authorization: Bearer <token>`.
- **JSON** means `Content-Type: application/json`.
- **Read / Admin** means either scope. **Local demo** routes are enabled by the local Docker setup.
- The request column lists the JSON body. The parameters column lists path and query values.

## Service checks and local access

Start Docker, check readiness, then issue a demo token before testing read routes.

| Route | Method | Request body | Response | Parameters | Headers | Access | Purpose and behavior |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `/healthz` | `GET` | None | 200 {status: ok} | None | None | Public | Checks whether the API process can respond. |
| `/readyz` | `GET` | None | 200 {status: ready}; 503 if unready or draining | None | None | Public | Checks the database connection and readiness to receive traffic. The scaling proxy uses this check. |
| `/swagger` or `/swagger/` | `GET` | None | 302 to /swagger/ from /swagger; 200 HTML at /swagger/ | None | None | Local demo | Opens the interactive Swagger interface for manual API calls. |
| `/openapi.json` | `GET` | None | 200 OpenAPI JSON | None | None | Local demo | Serves the API contract used by Swagger, including available operations and parameters. |
| `/v1/auth/demo-token` | `POST` | JSON {} | 201 {token, expiresAt}; 415 for non-JSON content type | None | JSON | Local demo | Issues a read-only bearer token that expires in one hour. Use it to authorize read requests. |
| `/v1/auth/login` | `POST` | JSON {email, password, role: user or admin} | 200 {token, expiresAt, role}; 400 invalid body; 401 wrong email, password or role; 415 non-JSON; 429 too many failures | None | JSON | Public | Exchanges an email and password for a one-hour bearer token. `user` gives read access, `admin` also opens the admin routes. An admin may request `user`; a user cannot request `admin`. |

Common errors use `application/problem+json`. Typical statuses are `400` for invalid input, `401` for missing or invalid auth, `403` for missing admin scope, `404` for a missing item, `409` for a state conflict, and `429` for a quota limit. A `429` can include `Retry-After`.

## Scheme, document and change reads

Use the ID returned by search for scheme details and history. AMC IDs come from the AMC list.

| Route | Method | Request body | Response | Parameters | Headers | Access | Purpose and behavior |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `/v1/schemes/search` | `GET` | None | 200 {items, page, hasMore} | Query: q required, 2-120 characters. Optional: amc UUID, category, status, docType, page, limit. | Bearer | Read / Admin | Find schemes by name, old alias, or near match. Filters narrow the result; docType matches linked non-draft documents. Try q=Axis Long Term Equity. |
| `/v1/schemes/{id}` | `GET` | None | 200 scheme, AMC, aliases, plans, status history and current document groups | Path: id = scheme UUID. Query: follow=true/false; default false. | Bearer | Read / Admin | Shows the scheme and its current links. Drafts have a separate group. Set follow=true to follow a merger successor. |
| `/v1/schemes/{id}/documents` | `GET` | None | 200 {items, page, hasMore}; items are stored versions | Path: id = scheme UUID. Optional query: type, page, limit. | Bearer | Read / Admin | Browse linked document history for a single scheme, including shared SAI and its addenda. Try type=KIM or type=SID. |
| `/v1/documents` | `GET` | None | 200 {items, page, hasMore}; each version includes AMC, type, draft, health and URL | Optional query: type, amc UUID, draft=true/false, page, limit. | Bearer | Read / Admin | Browse document history across all AMCs. Filter by type, AMC or draft status. Open a returned URL in a browser to read the PDF. |
| `/v1/amcs` | `GET` | None | 200 {items}; each AMC includes its current document groups | None | Bearer | Read / Admin | Lists AMCs with latest consolidated factsheets, shared SAIs and linked SAI addenda. Provides the AMC IDs used as filters. |
| `/v1/plans/lookup` | `GET` | None | 200 {plan, scheme}; 400 unless exactly one of isin or amfiCode; 404 | Query: isin or amfiCode. | Bearer | Read / Admin | Resolves an ISIN or AMFI code to its plan and scheme. |
| `/v1/categories` | `GET` | None | 200 {items: [{category, schemes}]} | None | Bearer | Read / Admin | Lists the exact category strings accepted by the search filter. |
| `/v1/status` | `GET` | None | 200 {generatedAt, jobs} | None | Bearer | Read / Admin | Last successful run per ingestion job and whether it is stale. |
| `/v1/changes` | `GET` | None | 200 {items, nextCursor, hasMore} | Optional query: since ISO timestamp, cursor, limit. Cursor takes precedence over since. | Bearer | Read / Admin | Lets a client sync incrementally. Begin with since or no cursor, then use nextCursor for subsequent reads. |

`GET /v1/admin/reviews` and `/v1/admin/job-runs` also accept `page` and return `hasMore`; reviews accept `reason`. Triggering a job that is already queued returns that run with 200. Search `page` is capped at 200. Document links carry `linkOnly: true` where the publisher forbids fetching the PDF. Writes that wait too long behind an ingestion run return 503 with `Retry-After`.

Pagination starts at page `1`. The default limit is `20` and the maximum is `50`. Follow `hasMore` or `nextCursor`. Supported document types are `SID`, `KIM`, `SAI`, `FACTSHEET` and `ADDENDUM`. Broken links have `url: null`.

## Admin jobs and reviews

Use a local admin token. Send live scraper requests individually. A `202` confirms the job was queued.

| Route | Method | Request body | Response | Parameters | Headers | Access | Purpose and behavior |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `/v1/admin/jobs/{name}/run` | `POST` | Empty body | 202 job-run record with id and status; 409 when live AMFI is disabled | Path: name = registered job, for example lifecycle or ppfas-factsheets. | Bearer | Admin | Queues one configured scraper or maintenance job. The worker executes it asynchronously. |
| `/v1/admin/job-runs` | `GET` | None | 200 {items} with run ID, status, attempts, found and failed counts | Optional query: limit. | Bearer | Admin | Find the run ID from a trigger response and check whether it is queued, running, succeeded, partial or failed. |
| `/v1/admin/job-metrics` | `GET` | None | 200 {windowDays: 7, items} with grouped runs, latest success, duration and counts | None | Bearer | Admin | Summarizes worker outcomes by source or job over the last seven days. |
| `/v1/admin/users` | `POST` | email, password (10 or more characters), role: user or admin | 201 {id, email, role}; 409 if the email exists | None | Bearer + JSON | Admin | Creates an account that can log in with `/v1/auth/login`. |
| `/v1/admin/reviews` | `GET` | None | 200 {items} with open review records | Optional query: limit. | Bearer | Admin | Find uncertain matches, coverage gaps or broken links that need a human decision. |
| `/v1/admin/reviews/{id}` | `POST` | decision: dismiss or link. Link also requires documentId, schemeId and evidenceUrl. | 204, empty body; 404 if the review is already resolved or missing | Path: id = review UUID. | Bearer + JSON | Admin | Dismiss a reviewed item or link a verified document to a scheme from the same AMC. Either decision resolves the review. |

Job names: `sebi-drafts`, `ppfas-factsheets`, `360-factsheets`, `ppfas-offers`, `ppfas-addenda`, `lifecycle`, `link-health`, `link-health-weekly`, and `amfi-master`. Live AMFI is opt-in.

## Admin document, lifecycle and key writes

Use a disposable database for sample writes. Dates use `YYYY-MM-DD` and evidence URLs use HTTPS.

| Route | Method | Request body | Response | Parameters | Headers | Access | Purpose and behavior |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `/v1/admin/documents` | `POST` | Required: amcId, type, url, evidenceUrl. Conditional: schemeIds, period, baseId, effectiveDate. Optional: title, date, variant, draft, reviewId. | 201 recorded document metadata | None | Bearer + JSON | Admin | Records an official PDF link with evidence. SID needs one scheme; KIM needs coverage; factsheet needs the first of the month; addendum needs a base and effective date. Only SIDs can be drafts. |
| `/v1/admin/schemes/{id}/lifecycle` | `POST` | Required: effective, evidenceUrl. Add evidence for a transition, or nfoOpen, nfoClose or maturity for a date update. Merger also needs successorId. | 200 updated scheme; 409 for invalid transition, dates or successor | Path: id = scheme UUID. | Bearer + JSON | Admin | Records an evidence-backed lifecycle change or dates. The required starting state depends on the selected transition. |
| `/v1/admin/amcs` | `POST` | name; optional sourceKey | 201 AMC; 409 if the key exists | None | Bearer + JSON | Admin | Adds an AMC so its drafts and schemes can match. |
| `/v1/admin/amcs/{id}/aliases` | `POST` | name | 201 alias; 409 if the name identifies another AMC | Path: id = AMC UUID. | Bearer + JSON | Admin | Teaches AMFI sync and draft matching a former or alternate AMC name. |
| `/v1/admin/amcs/{id}/merge` | `POST` | intoId | 200 {movedSchemes, movedDocuments, amcId} | Path: id = AMC to retire. | Bearer + JSON | Admin | Moves schemes and documents to the surviving AMC and keeps the old identity as an alias (rebrand or acquisition). |
| `/v1/admin/schemes` | `POST` | amcId, name, evidenceUrl; optional category, status, aliases, nfoOpen, nfoClose | 201 scheme; 409 if the name or alias exists | None | Bearer + JSON | Admin | Creates a scheme without AMFI sync. |
| `/v1/admin/schemes/{id}` | `PATCH` | evidenceUrl plus name and/or category | 200 scheme | Path: id = scheme UUID. | Bearer + JSON | Admin | Renames (old name kept as alias) or recategorises with history. |
| `/v1/admin/schemes/{id}/merge` | `POST` | intoId | 200 {schemeId}; 409 if the AMC differs | Path: id = duplicate scheme UUID. | Bearer + JSON | Admin | Folds a duplicate scheme into the one AMFI identified: plans, document links, history and aliases move. |
| `/v1/admin/clients` | `GET` | None | 200 {items} with key IDs, prefixes and expiry | None | Bearer | Admin | Finds client and key IDs needed for rotation or revocation. |
| `/v1/admin/clients/{id}` | `PATCH` | scope and/or rateLimit | 200 client; 409 if removing your own admin scope | Path: id = client UUID. | Bearer + JSON | Admin | Changes a client's scope or rate limit. |
| `/v1/admin/clients` | `POST` | name, scope (read or admin); optional rateLimit, default 600 | 201 {client, keyId, token} | None | Bearer + JSON | Admin | Registers a client and issues its first bearer key. Copy the returned raw token into a local secret variable. |
| `/v1/admin/keys/{id}/rotate` | `POST` | Empty body | 200 {keyId, token, oldKeyExpiresAt} | Path: id = existing key UUID. Action = rotate. | Bearer | Admin | Issues a replacement while the old key remains usable for up to 15 minutes. Verify the replacement before retiring the old key. |
| `/v1/admin/keys/{id}/revoke` | `POST` | Empty body | 200 {revoked: true} | Path: id = key UUID. Action = revoke. | Bearer | Admin | Immediately disables the selected key. Later requests with that token return 401. |
