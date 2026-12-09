# MF Document Registry: production edge-case register

*Last updated 9 December 2026.*

Scope: everything under `mf-document-registry/`, judged as a real deployed service that must run unattended, absorb new AMCs, schemes and plans, and survive publisher changes.

Every row now has a **Fix applied** column. Status words:

- **Fixed**: changed in code and covered by a test or a live run.
- **Mitigated**: risk reduced or made visible, but not removed.
- **Accepted**: left as is on purpose; the reason is given.
- **Open**: not changed. It needs a product decision or information I could not verify.

## How the fixes were checked

- 23 unit tests and 19 integration tests against a real PostgreSQL 17 in Docker. All pass.
- **Live AMFI** (previously unverified): the real feed (16,611 scheme rows, 14,501 NAV rows, 58 AMCs) parses with 0 skipped rows. A full sync into a local database finished in 19 s (`PARTIAL`, 205 reviews raised once), and a **second run** finished in 8 s as `SUCCEEDED` with 0 failures and **no new change-log rows** (20,554 before and after), confirming the nightly-noise fix on real data. Results: 3,822 schemes (2,209 active, 34 open NFOs from launch dates), 16,415 plans, 35,458 identifiers.
- **Other live sources:** PPFAS factsheets (53), 360 ONE (133), PPFAS offers (15), SEBI drafts (23 read) and link health (20 checked, 0 failed) all completed.
- **Alert webhook:** delivered to a local receiver in a test (success, failing receiver, refused remote http), and stale-source detection is tested against a real database.
- **TLS proxy:** Caddy ran in front of the API on `localhost`: HTTPS 200 with HSTS, HTTP redirects (308), API port not published, and the 27-check smoke script passed through it (0 failed).
- **Not verified:** a real deployment (real domain and certificate authority, managed database privileges and pooler mode, publisher behaviour from your server IP, Slack-style receivers). Search under heavy uncached concurrency still misses 150 ms on this hardware.
- **Not done:** reading SEBI's second listing page.

Severity: **P0** wrong data or a job that can never succeed. **P1** silent degradation or an operational dead end. **P2** hardening.

---

## 0. Fix first

| # | Issue | Fix applied |
|---|---|---|
| 1 | NAV parser hard-required 8 columns | **Fixed, but my premise was wrong.** I believed the live file had 6 columns; it has 8, so the original parser would have worked. The parser now reads by header name and handles both, and is verified on the real feed. |
| 2 | Daily NAV-date change updated every plan and flooded `/v1/changes` | **Fixed.** NAV dates are written in one bulk SQL statement and no longer produce a change-feed event. Only real changes (name, type, option, reactivation) do. |
| 3 | No way to create an AMC or scheme through the API | **Fixed.** `POST /admin/amcs`, `/admin/amcs/{id}/aliases`, `/admin/amcs/{id}/merge`, `POST /admin/schemes`, `PATCH /admin/schemes/{id}`. All audited. |
| 4 | `APP_ENV` defaulted to development | **Fixed.** No default: start-up fails without it. Swagger and demo-token routes need an explicit `development`. Compose, CI and `.env.example` set it. |
| 5 | PPFAS PDFs never link-checked | **Mitigated.** The "no download" policy is kept on purpose. Responses now carry `linkOnly: true` so clients know the health cannot be confirmed. |
| 6 | Reviews and job runs capped at 50 rows | **Fixed.** `page` and `hasMore` added; reviews also filter by `reason`. |
| 7 | `ACTIVE` never reverted to `INACTIVE` | **Fixed.** A scheme whose plans all have a NAV date older than 30 days (measured against the feed's newest date) is demoted, with status history. |
| 8 | AMC rebrand deadlocked that AMC's sync | **Fixed.** AMFI sync resolves AMC names through `AmcAlias`; the new alias and merge endpoints write it. Covered by an integration test. |
| 9 | One bad row aborted a whole source | **Fixed** for SEBI dates, PPFAS months, PPFAS addendum targets, 360 ONE other-host files and AMFI NAV/CSV rows: they are skipped or sent to review and logged. Layout changes that remove everything still fail the job on purpose. |
| 10 | No alerting, worker health check or retention | **Fixed.** Stale-source alerts for all jobs plus optional `ALERT_WEBHOOK_URL`; worker health check; hourly pruning with env-tunable windows. |

---

## 1. Plans: what we have and what will arrive

### 1.1 Found in the repo

| Source | What it contains |
|---|---|
| `tests/fixtures/amfi-master.csv` + `amfi-nav.txt` | One scheme, **Aditya Birla Sun Life Large & Mid Cap Fund**, with 4 plans: Regular Growth (100033), Regular IDCW (100034), Direct IDCW (119433), Direct Growth (119436). One closed-ended scheme, **JM FMF Series II - Yearly "A" Dividend** (103652), has no NAV row and no ISIN. |
| `prisma/seed.ts` | 17 AMCs, 12 schemes (Axis ELSS with alias Long Term Equity, Axis Nifty 50 Index, HDFC Nifty 50 Index, ICICI Pru Large Cap with alias Bluechip, HSBC Midcap with alias L&T Midcap, 7 PPFAS schemes). All start `INACTIVE`. |
| Model | `Plan` carries `planType`, `option`, `lastNavDate` and `active`. `active` is now maintained by the AMFI sync. Identity is `ExternalIdentifier` (`AMFI_CODE`, `ISIN`). Documents link to schemes, not plans. |

### 1.2 Plan shapes the code must tolerate

| ID | Case | Fix applied |
|---|---|---|
| PL-01 | New plan added to an existing scheme | **Fixed (already worked, now tested).** Integration test adds, renames and re-syncs plans. |
| PL-02 | New scheme with no NAV yet becomes `INACTIVE` | **Fixed.** A new scheme with no NAV and a launch date within 60 days is created `NFO_OPEN` (launch date as `nfoOpen`); its first NAV promotes it to `ACTIVE`. Tested. |
| PL-03 | Plan in CSV but absent from NAV | **Mitigated.** Type and option are now derived from the plan name, so they are no longer blank. Status stays `INACTIVE`. |
| PL-04 | Plan in NAV but not yet in CSV | **Fixed.** Counted as `navOrphans` in the `amfi_feed_parsed` log line. |
| PL-05 | Plan disappears from AMFI | **Fixed.** `Plan.active` set to false when the code is absent from the feed, and back to true if it returns. Tested. A partial feed that passes the 80% guard self-heals on the next sync. |
| PL-06 | Plan names split across two scheme names mid-rename | **Mitigated.** The review item is still raised, but now counts toward `failed` only once. |
| PL-07 | Two schemes sharing one name under an AMC | **Mitigated.** Differing categories open an `amfi_category_disagreement` review. |
| PL-08 | Plan variants beyond Direct/Regular × Growth/IDCW | **Fixed.** `normalizePlan` maps names to a small vocabulary: Direct, Regular, Institutional, Super Institutional, Retail, Unclaimed × Growth, IDCW, IDCW Payout, IDCW Reinvestment, Bonus. The raw text stays in `Plan.name`. Unit tested. |
| PL-09 | Segregated portfolio / side pocket | **Fixed.** Checked against the live feed: AMFI lists segregated portfolios under one parent-style name, 196 plans in only 14 schemes. They now group by that name and link to the parent scheme when it exists; otherwise one review is raised per scheme (not per plan). Integration tested. |
| PL-10 | SIF products | **Accepted.** SIF is out of scope for this registry; its filings are skipped on purpose and documented as a limit. |
| PL-11 | ETFs, FoFs, FMPs, interval funds | **Accepted.** FMP/series drafts still go to review by design. |
| PL-12 | Blank upstream plan type keeps the old value | **Accepted.** Unchanged; name-derived values make blanks rare. |
| PL-13 | Plan moves to another scheme | **Fixed.** Raises an `amfi_plan_moved` review instead of silently skipping. |
| PL-14 | No lookup by ISIN or AMFI code | **Fixed.** `GET /v1/plans/lookup?isin=` or `?amfiCode=`. Tested (case-insensitive ISIN, 400 and 404 paths). |

---

## 2. AMFI master sync

| ID | Case | Sev | Fix applied |
|---|---|---|---|
| AM-01 | 6-column NAV file | P0 | **Fixed (and a correction).** I had assumed the live NAV file had 6 columns. Checked live: it has 8 (Plan and Option), so the original parser would have worked. The header-driven parser handles both and is now verified on the real 16,611-row feed. |
| AM-02 | Column reordered or added | P1 | **Fixed.** Same change; verified on live data (0 skipped rows, 1 invalid ISIN). |
| AM-03 | Duplicate scheme code | P1 | **Fixed.** Duplicates are skipped and counted (`duplicateNavCodes`, `duplicateCsvCodes`). |
| AM-04 | Stray `;` in a row | P1 | **Fixed.** A wrong-width row is skipped and counted. |
| AM-05 | `N.A.` NAV value | P2 | **Fixed.** A row without a numeric NAV does not count as recent. |
| AM-06 | Date format changes | P1 | **Fixed.** If fewer than half of the NAV rows have a parsable date the sync is refused ("NAV dates unusable"), so a format change cannot deactivate everything. Unit tested. |
| AM-07 | Feed truncated by up to 20% | P1 | **Mitigated.** The 80% guard is unchanged. Absent plans are only marked inactive, and recover next sync. |
| AM-08 | Legitimate large shrink blocked forever | P1 | **Fixed.** `AMFI_ALLOW_SHRINK=true` lets one reviewed run through. |
| AM-09 | Unknown charset label | P2 | **Fixed.** Falls back to UTF-8. |
| AM-10 | Long sync under the global write lock | P0 | **Mitigated.** The per-plan UPDATE loop is gone (bulk statement). The 180 s transaction limit is unchanged. API writes no longer queue behind it (see OP-04). |
| AM-11 | NAV date churn creates thousands of updates and events | P0 | **Fixed.** Bulk update, no change event. Integration test asserts zero plan events on a date-only sync. |
| AM-12 | Dormant scheme stays `ACTIVE` | P0 | **Fixed.** Demotion with status history. Tested. |
| AM-13 | Stale AMFI feed marks new schemes inactive | P1 | **Fixed.** Recency is measured against the feed's newest NAV date, with a warning when the feed is older than 10 days. |
| AM-14 | Worker clock skew | P2 | **Fixed.** Same change. |
| AM-15 | Scheme rename | P1 | **Mitigated.** Code-based match already worked; `PATCH /admin/schemes/{id}` adds a manual rename that keeps the old name as an alias. |
| AM-16 | AMC rebrand blocks every scheme nightly | P0 | **Fixed.** Alias-aware sync, plus alias and merge endpoints. Tested end to end, including "no duplicate AMC is created". |
| AM-17 | New AMC appears | P2 | **Accepted.** Auto-created with a change-feed event. |
| AM-18 | Invalid ISIN dropped silently | P1 | **Fixed.** Counted as `invalidIsins` in the parse log. |
| AM-19 | Same ISIN under two codes | P1 | **Mitigated.** Review raised once, not counted every night. |
| AM-20 | ISIN header split in two later | P1 | **Fixed.** All `ISIN*` columns are read. |
| AM-21 | Resolved reviews keep `failed` non-zero | P1 | **Fixed.** `review()` returns whether the item is new; only new items count. |
| AM-22 | Name normalisation differs between sources | P2 | **Fixed.** `normalizedName` now applies the `Nifty50` → `Nifty 50` rule. |
| AM-23 | `ENABLE_AMFI=false` by default | P0 | **Mitigated.** The default is unchanged (live scraping is opt-in), but the admin create/alias/merge routes remove the dependency. Documented in the README. |
| AM-24 | AMFI blocks the portal | P2 | **Accepted.** Existing back-off, retries and stale alert apply. |

---

## 3. Document ingestion

### 3.1 SEBI drafts

| ID | Case | Sev | Fix applied |
|---|---|---|---|
| SB-01 | New AMC's first draft | P0 | **Fixed.** Create the AMC with `POST /admin/amcs`; the next run matches the draft and closes its review automatically. |
| SB-02 | Listing paginates | P1 | **Mitigated.** SEBI paginates (page 1 reads "1 to 25 of 28 records", so 3 drafts are missed today). The page-2 request needs a session and form token on an undocumented endpoint, and I did not keep probing it. The job now logs `sebi_listing_truncated` and opens a `sebi_listing_incomplete` review, so the gap is visible and the run reports `PARTIAL`. Reading page 2 is still open. |
| SB-03 | One odd date aborts all drafts | P0 | **Fixed.** Bad rows are skipped and logged (`sebi_rows_skipped`); abbreviated months like "Sept" are accepted. Tested. A live run parsed the real listing. |
| SB-04 | Title suffixes end up in scheme names | P1 | **Fixed.** `cleanTitle` strips "Draft SID", "Scheme Information Document" and "(Revised)" before matching and before naming a new scheme. Tested. |
| SB-05 | Draft later launches as a second scheme | P0 | **Mitigated.** Clean names make the draft match the AMFI name. Titles that differ more still need the alias route. |
| SB-06 | Re-filed draft not superseded | P1 | **Fixed.** A later filing marks the earlier draft of the same scheme `superseded`; it is hidden from the current draft group but kept in `/documents` history. Tested, including re-processing order. |
| SB-07 | Draft disappears from the listing | P1 | **Fixed.** A stored draft older than 14 days that no longer appears in the listing opens a `draft_missing_from_listing` review (once). |
| SB-08 | Series/FMP always review | P2 | **Accepted.** Intentional. |
| SB-10 | PDF on a different host | P1 | **Accepted.** Fails closed on purpose (host allowlist). |
| SB-11 | SEBI WAF returns 403/429 | P1 | **Mitigated.** Throttle responses no longer count as dead links; stale alerts go to the log and optional webhook. |
| SB-12 | Listing hash churn stores a blob twice a day | P1 | **Fixed.** Hourly pruning of snapshots no document version cites (90 days, configurable). |

### 3.2 PPFAS and 360 ONE

| ID | Case | Sev | Fix applied |
|---|---|---|---|
| PF-01 | Revised factsheet file name skipped | P1 | **Fixed.** Suffixed names (`-revised`, `-v2`) stay in the same edition, so the new link becomes a new version. Tested. |
| PF-02 | Month `sept` aborts the page | P1 | **Fixed.** Abbreviations accepted; an unknown month is skipped and logged. |
| PF-03 | Button text changes | P2 | **Accepted.** Fails closed with an alert. |
| PF-04 | 360 file on another host skipped silently | P1 | **Mitigated.** Now logged as `360_document_skipped`. |
| PF-05 | 360 file rename creates a duplicate edition | P1 | **Fixed.** Extra files are distinguished by position, not file name. One-time effect: existing extra-file rows get a new key on the next run. |
| PF-06 | 360 format drift skipped silently | P2 | **Fixed.** Skipped periods are now logged (`360_period_skipped`). This found a real bug: the live site pads some months (`" 07"`), which were being dropped. Trimmed now; the live job went from 131 to 133 editions. |
| PF-07 | New PPFAS scheme can never be added | P0 | **Mitigated.** `POST /admin/schemes` creates it; the offer then matches and its review closes itself. Unmatched offers count toward `failed` once. |
| PF-08 | Combined KIM card | P1 | **Fixed.** "A & B" / "A and B" headers are split and the KIM links to every scheme, but only when all of them match; otherwise it stays pending. Unit tested. |
| PF-09 | Card header has descriptive text | P1 | **Fixed.** Text after the scheme name in parentheses is dropped before matching. |
| PF-10 | Most addenda land in manual review | P1 | **Mitigated.** Counted once; manual link path exists. |
| PF-11 | Unknown addendum target aborts the listing | P0 | **Fixed.** The row is routed to review with the raw token. Tested. |
| PF-12 | Addendum reviews never auto-close | P1 | **Fixed.** Closed when the addendum is stored. |
| PF-13 | Addendum has no effective date | P1 | **Fixed.** `date` and `effectiveDate` are set from the listing. |
| PF-14 | Silent PDF replacement undetected | P1 | **Accepted.** Follows from the no-download policy. |
| PF-15 | Page re-hashed per offer | P2 | **Fixed.** One snapshot per run. |

### 3.3 Link health

| ID | Case | Sev | Fix applied |
|---|---|---|---|
| LH-01 | PPFAS links never verified | P0 | **Mitigated.** See §0 #5 (`linkOnly`). |
| LH-02 | DNS, TLS, 5xx, timeout never reach `BROKEN` | P0 | **Fixed.** Transient failures count toward a 7-failure streak (3 for a wrong body or 404/410). A dead host now ends `BROKEN`. |
| LH-03 | 403/429 treated as failures | P1 | **Fixed.** Throttling no longer changes the count or health. |
| LH-05 | Dynamic PDFs create unbounded versions | P1 | **Fixed.** 50 versions per URL cap (logged as `version_cap_reached`); reads load the latest 25. |
| LH-06 | Broken-link review never closes | P1 | **Fixed.** Closed when the link recovers. |
| LH-07 | Throughput about 25 links per 80 s | P1 | **Mitigated.** Batch 40, continuation after 3 s, worker polls again after 1 s following a job. Per-host pacing (2.1 s) is unchanged, so large corpora still take hours. |
| LH-08 | Daily pass ignores `INACTIVE` schemes | P1 | **Accepted.** The weekly pass covers them. |
| LH-09 | Back-off forgotten on restart | P2 | **Accepted.** |
| LH-10 | robots fetch failure | P2 | **Accepted.** |

### 3.4 Document model

| ID | Case | Sev | Fix applied |
|---|---|---|---|
| DM-01 | No "superseded" marker | P2 | **Accepted.** |
| DM-02 | Admin and scraper draft keys differ | P1 | **Fixed.** An admin draft must cite the SEBI filing page as `evidenceUrl`, which is the scraper's key, so duplicates cannot occur. Tested (400 otherwise). |
| DM-04 | `/v1/amcs` loaded all factsheet history | P1 | **Fixed.** Only each AMC's latest factsheet month and the SAI group are loaded; versions capped at 25. |
| DM-05 | `/v1/schemes/:id` loaded every version | P1 | **Mitigated.** Versions capped at 25 per document. |
| DM-06 | Evidence is a listing URL | P2 | **Accepted.** |

---

## 4. Scheme lifecycle

| ID | Case | Sev | Fix applied |
|---|---|---|---|
| LC-01 | Seeded schemes start `INACTIVE` | P1 | **Accepted.** Seed is unchanged; the AMFI sync or an admin promotes them. |
| LC-02 | `NFO_CLOSED → ACTIVE` needs NAV or a manual call | P1 | **Accepted.** |
| LC-03 | Draft stuck after the NFO window passed | P1 | **Mitigated.** The `lifecycle` job opens a `lifecycle_dates_passed` review for it. |
| LC-04 | Transition needs matching attribute history | P1 | **Fixed.** `POST /admin/schemes` now records attribute history for NFO dates, so the lifecycle job can act on them. Tested. |
| LC-05 | Back-dated `effective` | P2 | **Accepted.** Seed bootstrap history is dated on the seed day, so a strict "not earlier than the last entry" rule would block legitimate corrections. |
| LC-07 | Merger target later merges or winds up | P2 | **Fixed.** When a scheme merges, schemes that previously merged into it are re-pointed to the new successor, so `?follow=true` reaches a live scheme. Tested. |
| LC-08 | `MERGED` scheme still receives AMFI updates | P2 | **Accepted.** |
| LC-09 | Draft aging is a review only | P2 | **Accepted.** |
| LC-11 | No endpoint to create or rename a scheme | P0 | **Fixed.** `POST /admin/schemes` and `PATCH /admin/schemes/{id}`, with duplicate-name checks. Tested. |
| LC-12 | Wind-up or maturity needs a human | P2 | **Accepted.** Trustee evidence is required by design. |

---

## 5. Search and read API

| ID | Case | Sev | Fix applied |
|---|---|---|---|
| RD-01 | Search p95 3.5 s vs 150 ms target | P0 | **Mitigated.** Measured on 3,822 real schemes: the planner chose a sequential scan (about 40 ms, growing with the catalogue); the search is now steered to the trigram indexes. Uncached, sequential: p50 58 to 31 ms, p95 88 ms. At 20 concurrent clients p95 fell from 314 to 232 ms and throughput rose from 93 to 142 req/s. Under 20-way uncached load the 150 ms target is still missed on this laptop (load generator and database share it); the 5 s Redis cache and extra replicas are the next levers. A larger DB pool made it worse. |
| RD-02 | Deep paging (OFFSET 500k) | P1 | **Fixed.** Search `page` is capped at 200. |
| RD-03 | Dead exact match outranks active near match | P1 | **Fixed.** `ACTIVE` schemes get a small score bonus (0.05). |
| RD-04 | Short or punctuation-only queries | P2 | **Accepted.** |
| RD-05 | Only `pru` is expanded | P2 | **Fixed.** The synonym map is extensible: `SEARCH_SYNONYMS='{"l&t":"larsen"}'`. Only `pru` is built in. |
| RD-06 | Category filter needs exact strings | P1 | **Fixed.** `GET /v1/categories`. |
| RD-07 | Per-process 5 s caches disagree | P2 | **Accepted.** |
| RD-08 | `no-store`, no ETag | P2 | **Accepted.** Express already sends a weak ETag and answers conditional requests; `no-store` is kept deliberately so intermediaries never serve stale registry data. |
| RD-09 | Change log never pruned | P1 | **Accepted.** 365-day retention is configurable and consumers are expected to sync far more often; no 410 was added because sequence gaps make a reliable test impossible. |
| RD-10 | Change feed noise | P1 | **Fixed.** See §0 #2. |
| RD-11 | No freshness signal | P1 | **Fixed.** `GET /v1/status`. |
| RD-12 | Inherited SAI matches `docType=SAI` | P2 | **Accepted.** |
| RD-13 | Drafts hidden from `docType` filter | P2 | **Accepted.** |

---

## 6. Auth, admin, operations

### 6.1 Auth and admin

| ID | Case | Sev | Fix applied |
|---|---|---|---|
| AU-01 | Missing `APP_ENV` = development | P0 | **Fixed.** See §0 #4. |
| AU-02 | `API_KEY_SECRET` rotation invalidates all keys | P1 | **Fixed.** `API_KEY_SECRET_PREVIOUS` keeps keys issued under the old secret valid during a rotation. Tested. |
| AU-03 | Lost key ID, no listing | P1 | **Fixed.** `GET /admin/clients` lists clients with key IDs, prefixes and expiry (never hashes). |
| AU-04 | Cannot change scope or limit | P1 | **Mitigated.** `PATCH /admin/clients/{id}` changes scope and rate limit, and refuses removing your own admin scope. Deleting a client is not added; revoke its keys. |
| AU-05 | Second rotate returns 404 | P2 | **Accepted.** Blocking a second rotation prevents the old key's expiry being extended indefinitely; revoke it instead. |
| AU-06 | Invalid-token flood costs a DB lookup | P1 | **Fixed.** More than 30 failed attempts a minute per address returns 429 before any lookup; `TRUST_PROXY` makes the address correct behind a proxy. |
| AU-07 | Fixed-window quota, lost reservations | P2 | **Accepted.** Fixed one-minute windows are simple and bounded; the replica block reservation is cut at 16 requests. |
| AU-08 | Two DB round trips per request | P1 | **Accepted.** Caching key lookups would delay revocation, and the "revoked key fails immediately" guarantee is tested. |
| AU-10 | Duplicate job triggers | P2 | **Fixed.** A job already queued in the last 10 minutes is returned (200) instead of queuing another. |

### 6.2 Worker, locks, scheduler

| ID | Case | Sev | Fix applied |
|---|---|---|---|
| OP-01 | One job at a time fleet-wide | P1 | **Accepted.** A design choice; extra workers only add failover. |
| OP-02 | Transaction-mode pooler breaks advisory locks | P0 | **Mitigated.** Start-up logs `database_pooler_suspected`; the README says to use a direct connection. |
| OP-03 | Deploy mid-job burns an attempt | P1 | **Fixed.** SIGTERM aborts the job at its next checkpoint and re-queues it with the attempt returned. Seen working in the live smoke run. |
| OP-04 | API writes hang behind ingestion | P1 | **Fixed.** API writes wait at most 10 s for the lock, then return 503 with `Retry-After`. |
| OP-05 | Missed days not caught up | P2 | **Mitigated.** Staleness alerts now cover every job. |
| OP-06 | Wedged worker undetected | P1 | **Fixed.** Worker health check on a heartbeat file touched every 15 s. |
| OP-07 | Alerts limited to 4 jobs, console only | P1 | **Fixed.** All jobs (AMFI only when enabled), plus optional `ALERT_WEBHOOK_URL`. |
| OP-08 | Tables never pruned | P1 | **Fixed.** Hourly maintenance prunes job runs, resolved reviews, change log and unreferenced source pages. |
| OP-09 | `pg_trgm` needs privilege | P1 | **Accepted.** Documented; the migration is unchanged. |
| OP-10 | Indexes created without `CONCURRENTLY` | P2 | **Accepted.** |
| OP-11 | Runs `.ts` directly on Node 24 | P2 | **Accepted.** Node is pinned in the image and `engines`. |
| OP-12 | No request IDs or access log | P1 | **Mitigated.** `X-Request-Id` and a JSON access line per request. No metrics endpoint added. |
| OP-15 | No TLS-terminating proxy included | P1 | **Fixed.** `compose.proxy.yaml` plus `docker/Caddyfile` add a TLS-terminating proxy with HSTS and health checks; the API port is no longer published. Config validated; not run against a real domain. |

---

## 7. Tests

Added in this pass:

- **Unit (`tests/edgecases.test.mjs`):** header-driven AMFI parsing, skip-and-count of bad or duplicate rows, `N.A.` prices, plan normalisation, SEBI bad rows and "Sept", PPFAS revised files and odd months, unknown addendum targets, draft title cleaning.
- **Integration (`tests/integration/edgecases.test.mjs`):** bulk NAV writes with no change events, promotion and demotion with history, plan deactivation and reactivation, review counting and auto-close, and the AMC/scheme/alias/merge/lookup/clients/paging admin surface including the rebrand flow.
- Integration files now run one at a time (`--test-concurrency=1`) because the AMFI sync's plan deactivation is global.

Also added: new-scheme NFO status, draft supersede, merger re-pointing, NFO-date history, secret rotation, NAV-date guard, combined KIM headers and padded 360 ONE months.

Still missing: live-captured AMFI fixtures, link-health failure classification (needs an HTTP stub), the shutdown re-queue as an automated test, and a varied-search load test against the 150 ms target.

---

## 8. Decisions still needed from the product owner

1. Is `ENABLE_AMFI=true` the production default? The admin routes now cover the `false` case, but auto-discovery needs `true`.
2. Who receives alerts? `ALERT_WEBHOOK_URL` is wired but empty.
3. May the registry call SEBI's pagination endpoint? It needs a session and token and is undocumented, so I stopped short of automating it (SB-02).
4. Is 150 ms p95 required under heavy uncached load (RD-01)? If so, plan for more API replicas and keep Redis on.

---

## 9. Edge cases found by testing on real data, and how each was fixed

These were not in the original analysis. They surfaced when the code ran against the live AMFI, SEBI, PPFAS and 360 ONE sources, or when the API was fuzzed. Each fix was applied to the real local database and re-checked.

| # | What happened | How it was found | Impact | How it was fixed |
|---|---|---|---|---|
| 1 | A NUL byte (`%00`) in a search query returned HTTP 500 | Fuzzing 35 odd requests against the API | PostgreSQL text cannot hold NUL, so any client could trigger server errors (and error-log noise) | A request guard rejects a NUL anywhere in the path, query or JSON body with 400. Integration tested on search and two admin routes. |
| 2 | The same AMC existed twice: `mahindra manulife` (seed) and `mahindra manulife investment management pvt ltd` (AMFI); likewise `nippon india` (7 SEBI drafts) and `nippon life india` (528 schemes) | Listing AMCs after the first live AMFI sync (61 AMCs for 58 feed keys) | Schemes and documents of one brand split across two records; searches and drafts matched the wrong one | AMC identity is now a canonical key; the sync folds duplicates together (schemes, documents, aliases move, old names kept as aliases). Real result: 61 to 59 AMCs, Mahindra 28 schemes, Nippon 535 schemes plus its 7 drafts. Also exposed as `POST /admin/amcs/{id}/merge`. |
| 3 | AMC legal names did not normalise: "UTI Asset Mgmt. Co. Ltd.", "PGIM India ... Private Limite" (truncated upstream), "quant Money Managers Limited", "LIC Mutual Fund Asset Management Limited" | Reading the 58 AMC keys from the live feed | Awkward keys that would also have duplicated AMCs whenever a seed used a short name | `amcKey` strips legal words from the end, treats "(India)" as legal only after "Asset Management", and maps "Nippon Life India" to "Nippon India". Existing AMCs match through their canonical key, so deployed databases do not get duplicates. Unit tested on 14 real names. |
| 4 | Scheme names with a rename suffix, such as "ICICI Prudential Large Cap Fund (erstwhile Bluechip Fund)" (23 in the feed, one nested and unbalanced) | A seeded scheme with no plans next to an ACTIVE AMFI scheme of the same fund | The seed record was never matched, so the fund appeared twice, one copy empty | Names are compared without the "(erstwhile/formerly/previously ...)" suffix, the suffix-free name is stored as an alias, and the scheme still carries AMFI's full name. Integration tested. |
| 5 | A database that already contained such a duplicate kept raising an identity-conflict review forever | The real local database after fix 4 | Needed a manual fix on every deployed copy | The sync folds a placeholder (no plans) into the scheme AMFI identified: plans, document links, history, aliases and succession links move; the duplicate is deleted. Real result: the empty ICICI copy merged into the ACTIVE one (5 plans, 2 aliases). Also `POST /admin/schemes/{id}/merge`. |
| 6 | 196 open "segregated parent required" reviews after the segregated-portfolio fix | Counting reviews after re-syncing | The old per-plan reviews were obsolete but nobody could tell | AMFI-raised reviews now close themselves when a later sync no longer raises them. Real result: 211 to 15 (the 15 are genuine: those parents are not in the feed). |
| 7 | Plan options in the real feed were messier than assumed: "IDWC Option", "Cumulative", "IDCWREINVESTMENT", "Monthly Payment Plan", dozens of "Unclaimed Redemption ..." | Counting distinct options in the 16,611 real rows | Clients could not filter plans reliably | Normaliser maps them to Growth, IDCW, IDCW Payout, IDCW Reinvestment, Bonus, Unclaimed Redemption; only 4 rare values stay raw. |
| 8 | 360 ONE sends some months with a leading space (`" 07"`) | A new "period skipped" log line on the live run | Those editions silently never appeared | Values are trimmed before validation; the live job rose from 131 to 133 editions. |
| 9 | Segregated portfolios are 196 plans in only 14 schemes, grouped by AMFI under a parent-style name | Inspecting the real rows | 196 separate reviews for 14 problems | Grouped by scheme, linked to the parent scheme when it exists, otherwise one review per scheme. |
| 10 | SEBI lists 28 drafts but page 1 holds 25 | Reading the live page ("1 to 25 of 28 records") | 3 drafts never read, with no warning | Detected and reported (`sebi_listing_truncated` and a review, run shows `PARTIAL`). Reading page 2 needs an undocumented token-based call, so it is left for your decision. |
| 11 | The original claim that the live NAV file has 6 columns was wrong; it has 8 | Downloading the real file | Would have mis-prioritised a fix | Corrected in the register; the parser reads by header and handles both. |
| 12 | Five "draft identity required" reviews, three of them resolved themselves on the next SEBI run | Re-running the drafts job after the AMFI sync created the AMCs | Looked like a bug; it was stale state | Confirmed the existing self-resolution works. The three left are real: a brand-new AMC (Arudha, add it with `POST /admin/amcs`) and two FMP series (review by design). |
| 13 | A client that sent a bad token tripped the failed-auth limiter and then got 429 on valid requests too | My own smoke run with a mis-created read token | Confusing symptom for operators | Working as designed (30 bad tokens per minute per address). Documented in the live guide: a burst of 429s after 401s means a misconfigured client; wait 60 s. |
| 14 | Test files running in parallel deactivated each other's plans, and a persistent test database reused an ISIN | Intermittent integration failures | Flaky tests that hid real results | Integration files run one at a time; tests generate unique valid ISINs. |

Left as genuine data-quality items, not bugs: 8 ISINs that AMFI assigns to two plan codes, and 1 scheme whose category AMFI states two ways. Both stay as reviews for a person to judge.

