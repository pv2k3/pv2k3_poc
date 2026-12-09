# MF Scheme Document Registry

## 1. Architecture

**Prodigy Pro interview assignment · Design note**

*Revised 9 December 2026: production hardening, data-quality fixes, deployment and API additions. The text below reflects that revision; the PDF export predates it.*

Prodigy Pro needs one place to find official mutual fund documents. This POC pulls links from selected publisher sites, keeps the evidence used to match them, and serves the stored results through an authenticated API.

```mermaid
flowchart TB
  Client["Prodigy Pro client"] -->|"Bearer key · /v1"| Proxy["HAProxy<br/>Optional Docker scaling overlay"]
  Proxy -->|"Healthy replicas"| API["Express API"]
  API -->|"Reads · auth · admin triggers"| PG[("PostgreSQL<br/>Registry, job runs, change feed")]
  API <-->|"Search cache · 5 s"| Redis[("Redis")]
  Timer["IST schedule"] -->|"Queue due slot"| Worker["Scheduler and worker"]
  Worker <-->|"Claim jobs · save results"| PG
  Worker -->|"Fetch official listings"| Sources["SEBI · PPFAS · 360 ONE<br/>AMFI master when enabled"]
```

*Figure 1. In the scaling demo, HAProxy routes to healthy API replicas. The default Compose setup exposes one API directly. In both setups the worker owns publisher requests and the API serves previously stored results during source outages.*

**What works in the POC.** SEBI active drafts, PPFAS and 360 ONE factsheets, and PPFAS SID, KIM, SAI and supported addenda. AMFI master sync is opt-in. The client can search by name or alias, read document history and poll the change feed.

**One example.** The worker picks up a SEBI draft, records its filing page and links it to a scheme if the evidence is clear. The scheme API shows that link in its draft group. A confirmed offer document can later sit alongside it, with both records retained in history.

## 2. Data model and matching

```mermaid
erDiagram
  direction LR
  AMC ||--o{ SCHEME : manages
  AMC ||--o{ DOCUMENT : publishes
  SCHEME ||--o{ PLAN : offers
  PLAN ||--o{ EXTERNAL_IDENTIFIER : has
  SCHEME ||--o{ SCHEME_ALIAS : keeps
  SCHEME ||--o{ STATUS_HISTORY : records
  SCHEME ||--o{ DOCUMENT_SCHEME : links
  DOCUMENT ||--o{ DOCUMENT_SCHEME : links
  DOCUMENT ||--o{ DOCUMENT_VERSION : versions
  SOURCE_PAGE ||--o{ DOCUMENT_VERSION : supports
```

*Figure 2. Core registry entities. The join table lets one combined KIM cover several schemes. An AMC's SAI is inherited by its schemes, and a factsheet stays at AMC level when coverage is unclear.*

| Record | What I keep |
| --- | --- |
| Scheme and plan | Stable scheme UUID, AMC, name, aliases, status, successor and parent links. AMFI code anchors the plan and ISIN supplies additional identity evidence. |
| Document and version | Logical identity, type, period, variant and optional base document. Versions keep observed and resolved URLs, source, timestamps, health and content hash when PDF fetching is permitted. |
| Source page | Listing URL and captured response, deduplicated by URL and body hash. This provides the evidence for later checks. |

**Matching rule.** Normalize the title, restrict candidates to the identified AMC, and accept only a unique exact match against the current name or a verified alias. Ambiguous names, numbered series ranges and uncertain coverage go to review. Search is intentionally more tolerant and uses trigram ranking to show multiple candidates.

**Versioning rule.** Repeated observations reuse the existing version. New bytes at the same URL create another version when inspection is permitted. PPFAS PDFs stay links-only and preserve publisher query strings. The registry keeps evidence snapshots and hashes while discarding fetched PDF bytes.

## 3. Scheme lifecycle

```mermaid
---
config:
  state:
    rankSpacing: 20
    nodeSpacing: 36
    padding: 6
---
stateDiagram-v2
  direction TB
  [*] --> DRAFT_FILED
  DRAFT_FILED --> WITHDRAWN: confirmed withdrawal
  DRAFT_FILED --> NFO_OPEN: verified dates
  WITHDRAWN --> NFO_OPEN: late launch
  NFO_OPEN --> NFO_CLOSED: end date passed
  NFO_CLOSED --> ACTIVE: recent NAV
  INACTIVE --> ACTIVE: recent NAV
  ACTIVE --> MERGED
  ACTIVE --> WOUND_UP
  ACTIVE --> MATURED
```

*Figure 3. Typical state transitions. Recent NAV can also promote a draft, withdrawn draft or open NFO. With evidence, an inactive scheme can merge, wind up or mature, and a closed NFO can mature.*

| PDF cases | Evidence and API behaviour |
| --- | --- |
| 1–2 · Draft and withdrawal | Store the SEBI draft separately. Withdraw on confirmed evidence and keep the filing. Listing disappearance or an unknown final-observation date goes to review. |
| 3–5 · NFO and NAV | Use verified dates for open and close. Corrections keep prior dates in history. Recent NAV activates the same scheme record. |
| 6–7 · Rename or transfer | Preserve the UUID and old scheme aliases on a verified rename. AMC rebrands and acquisitions require a reviewed identity migration and SAI update. |
| 8–9 · Merger | Record the verified successor. Several old schemes can point to one survivor. The API can follow succession. When the survivor itself later merges, earlier mergers are repointed to the new survivor. |
| 10–12 · Attributes and closure | Record category changes and new SID versions. Require trustee evidence for wind-up. Confirmed maturity dates drive scheduled transitions. Retain historical documents. |
| 13–14 · Side pockets and plans | Require a verified parent for a segregated portfolio. AMFI lists segregated portfolios under a parent-style name, so they are grouped by that name and linked to the parent scheme when it exists; otherwise one review is raised per scheme. Keep plan changes under their scheme and leave document coverage at scheme level. Plan type and option are normalised to a small vocabulary. |
| 15–18 · Document changes | Link an addendum to its base when known, record effective dates, retain hash revisions, review permanently broken links and support multi-scheme KIMs. |
| 19–22 · AMC and name edge cases | Master sync can discover an AMC. Duplicate AMCs (a seeded short key and an AMFI legal name) and duplicate schemes (`(erstwhile ...)` renames, seed placeholders) are folded together automatically, and admins can merge them or record aliases. Exits require reviewed transfer or wind-up evidence. Search ranks colliding names. SIF is outside the implemented adapters. |

## 4. Sources and factsheet editions

```mermaid
flowchart LR
  Fetch["Fetch listing"] --> Parse["Parse candidates"]
  Parse --> Match{"Coverage clear?"}
  Match -->|Yes| Save["Save link and evidence"]
  Match -->|Uncertain| Review["Review queue"]
```

*Figure 4. Adapters return candidates. They share the matching and persistence rules from page 2.*

| Publisher | Where and format | How I detect an edition |
| --- | --- | --- |
| [PPFAS](https://amc.ppfas.com/downloads/factsheet/) | Edition blocks on the factsheet page. Consolidated PDF, digital rendition and a separate portfolio download. | Pick the factsheet PDF, read its reporting month and preserve URL query changes. |
| [360 ONE](https://www.360.one/asset/mutual-funds/downloads/) | Downloads page embeds structured data. Regular and Fund variants can appear together. | Use publisher year, month and variant. A filename can refer to the following month. |
| [HDFC](https://www.hdfcfund.com/mutual-funds/factsheets), [SBI](https://www.sbimf.com/factsheets), [Quant](https://quantmutual.com/downloads/factsheet) | Research examples. HDFC has separate categories, SBI has a month picker and Quant lists dated PDFs. | Check the period and intended coverage before adding an adapter. |

**When to look.** October 2026 editions were already published when checked. PPFAS later showed a revised October link. Neither publisher had a verified fixed release date in this research, so the worker checks daily and deduplicates by edition and variant.

**Regulator sources.** For SEBI, follow the active-listing row to the filing page and validate the official PDF link. Keep filing date and final-observation date distinct. AMFI CSV and NAV data join by scheme code when enabled. Broader final-document discovery from SEBI and AMFI remains open. [SEBI filings](https://www.sebi.gov.in/filings/mutual-funds.html) · [SEBI master circular](https://www.sebi.gov.in/sebi_data/attachdocs/mar-2026/1774024028162.pdf#page=8)

## 5. Scheduling and failure handling

**Default checks in IST**

| Job | Cadence |
| --- | --- |
| SEBI drafts | 07:00 and 19:00 daily |
| PPFAS and 360 ONE factsheets | 08:00 and 08:10 daily |
| PPFAS final offers and SAI | 09:00 daily. PPFAS addenda run Monday at 09:30. |
| Lifecycle and link health | Lifecycle daily at 00:15. Link health daily at 10:00 for eligible current links, with a broader Sunday 11:00 pass. |
| AMFI master | 23:30 daily when enabled |

A schedule slot is keyed by job, date and time. A PostgreSQL session lock lets one worker claim a run across replicas. A heartbeat tracks active runs. Failed or abandoned attempts can retry, up to three attempts. The scheduler catches up on elapsed slots from the current IST day. Admins can queue supported jobs and inspect outcomes and timing.

| Failure | Response |
| --- | --- |
| Source is slow, blocked or throttled | Pace requests, honor robots rules and pause requests to a host after 403 or 429. Continue serving stored data. |
| Parser returns an empty listing | Fail the job for inspection and keep existing records. |
| Worker loses its connection | Release the session lock, reclaim when the heartbeat is stale and rely on idempotent writes. |
| Link is repeatedly confirmed broken | Withhold the URL and open a rediscovery review. |
| Redis is unavailable | Use the API process cache or PostgreSQL. Queue state stays in PostgreSQL. |
| Publisher or AMFI changes its layout | Read the AMFI NAV file by header, skip and count bad rows, and refuse a feed whose dates mostly fail to parse. Parsers skip an odd row instead of failing the listing, and fail the job only when nothing usable remains. |
| A review no longer applies | AMFI reviews close themselves when a later sync stops raising them; offer, addendum and broken-link reviews close when the cause is fixed. |
| Deploy or restart during a job | The job is returned to the queue with its attempt given back, so a deployment cannot exhaust the retry budget. |
| Ingestion holds the registry write lock | API writes wait at most ten seconds and answer 503 with Retry-After. |
| A source goes stale | The worker logs a `source_stale` event and can post it to a webhook; `GET /v1/status` reports each job's freshness. |

## 6. Scaling, trade-offs and remaining scope

**Measured with Redis.** The 200 requests/sec mixed scenario completed all 20,000 requests. Search p95 was **3.50 s** across 7,000 searches against the assignment target of **under 150 ms**. This was a local Docker run using a synthetic corpus of 2,000 schemes, 15,000 plans and 100,000 document versions. A later run on **3,822 real AMFI schemes** (16,415 plans, one API process, no cache) measured search p95 of **88 ms** for sequential requests and **232 ms** with 20 concurrent clients, after steering the search to its trigram indexes. Under concurrent uncached load the target is still missed on development hardware, so Redis and API replicas remain the next levers.

**Autoscaling demo.** HAProxy checks replica readiness. A host PowerShell controller adjusts the API between one and three containers based on sustained CPU usage. Replicas share PostgreSQL and Redis and use five database connections each. A synthetic CPU test verified **1 → 3 → 1** replicas and authenticated requests through all three. The mixed-traffic measurement used one API process.

**My plan at 10× load**

1. Profile varied search first. Tune trigram candidate queries and check query plans before adding API replicas.
2. Compare one and multiple replicas using the same workload. Measure cache hit rates, database pool waits and shared quota contention. Repeat behind ingress with ingestion enabled.
3. Scale workers by source once per-source locking and shared host pacing are in place. Keep publisher work off the request path.

| Decision | Why I chose it |
| --- | --- |
| PostgreSQL queue, Redis search cache | Queue state, leases and continuation writes stay together in PostgreSQL. Redis suits short-lived search results. BullMQ would add another place to coordinate job state. |
| PostgreSQL search | Trigram indexes support aliases and typo-tolerant lookup in the same database. A separate search service would add index synchronization work. |
| Verified matches and link storage | Ambiguous candidates stay in review. Storing every PDF would add storage and redistribution concerns. |

**Current boundaries.** The POC covers one regulator filing adapter and two AMC factsheet adapters. Final SEBI and AMFI filing discovery, wider addenda coverage, a dedicated year-end SAI schedule and automated AMC migrations remain open. SEBI paginates its draft listing; only the first page is read, and the shortfall is reported as a review. AMFI master access is opt-in. The 48-hour soak is pending. Recorded-fixture tests, the OpenAPI spec and two Postman collections (a task-based one and a fully asserted one run with Newman) support the live interview walkthrough.
