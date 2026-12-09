# Load test with 10,000 simulated users

## 8 December 2026 Redis rerun

The 200 requests/sec mixed-traffic scenario completed **20,000 of 20,000** requests on a disposable Docker stack with one API process, Redis enabled, and the same synthetic corpus and request mix. Elapsed time was 102.85 seconds including drain. Overall p95 was 3.49 seconds and search p95 was 3.50 seconds across 7,000 search requests. The search target remains under 150 ms. The isolated Redis instance recorded 1,995 hits and 7,020 misses across benchmark seeding, warmup, and the timed run. The run did not isolate how much of the timing difference came from Redis.

The [autoscaling smoke test](../README.md#optional-docker-scaling-demo) used synthetic CPU load to verify scale-up, scale-down and proxy routing. A mixed-traffic comparison across API replica counts remains open.

## 8 December 2026 baseline

The registry completed all requests at 100 offered requests/sec, with search p95 of 193 ms. It completed all requests at 200 offered requests/sec after the history query fix, with search p95 of 4.79 seconds. The heavier tests produced widespread timeouts. The assignment's 150 ms p95 search target was missed in every measured mixed-traffic run.

## Test setup

- One Node 24 API process and PostgreSQL 17.12 on a local Docker host with 8 vCPUs and 5.63 GiB of memory available to Docker. The generator ran in a separate Node process on the same host.
- A disposable benchmark database with 2,000 schemes, 15,000 plans, and 100,000 document versions. The corpus uses one synthetic AMC and three clusters of similar scheme names. A temporary high-quota API key represented a single Prodigy Pro integration serving the simulated users.
- Traffic mix was 35% search, 45% scheme details, 15% document history and 5% AMC listings. Search used varied scheme names and typos. Each paced user made one or two requests depending on the scenario.
- The client used up to 256 pooled HTTP connections and a ten-second deadline per dispatched request. Latency includes client queue time from the intended arrival. The burst queued 10,000 requests behind that connection pool.
- The test exercised authenticated reads without a production HTTPS proxy or concurrent ingestion in the benchmark database.

## Results after the history query fix

| Scenario for 10,000 users | Requests | HTTP 200 | Timeouts | Successful requests/sec including drain | Successful p95 | Successful p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Light, 1 action each over 100 s (100/s offered) | 10,000 | 10,000 | 0 | 100.0 | 156 ms | 245 ms |
| Browse, 2 actions each over 100 s (200/s offered) | 20,000 | 20,000 | 0 | 190.5 | 4.82 s | 5.18 s |
| Peak, 2 actions each over 40 s (500/s offered) | 20,000 | 2,570 | 17,430 | 51.4 | 8.88 s | 9.77 s |
| Burst, 1 action each queued together | 10,000 | 1,864 | 8,136 | 169.6 | 9.65 s | 10.07 s |

These runs produced no non-200 HTTP responses. The successful-only percentiles in the peak and burst rows exclude timed-out requests. Including all outcomes, p95 was 10.08 seconds for peak and 10.98 seconds for burst. The last burst requests were dispatched after their nominal arrival when the generator submitted the batch.

| Route | Successful p95 at 100 offered requests/sec | Successful p95 at 200 offered requests/sec |
| --- | ---: | ---: |
| Search | 193.2 ms | 4.79 s |
| Scheme details | 122.5 ms | 4.82 s |
| Document history | 116.3 ms | 4.91 s |
| AMC listings | 99.4 ms | 4.79 s |

## Regression found and fixed

The initial mixed run at 200 offered requests/sec timed out on 18,313 of 20,000 requests. At 500 offered requests/sec it timed out on 19,209 of 20,000 requests. A database sample showed about 5.7 cores in use during the initial run. The document history route originally filtered versions through their parent relations before sorting and paging.

The updated route first retrieves document IDs eligible for the scheme and type. It pages versions for those IDs and reads their document metadata from the first query. The result retains the original shared SAI and SAI-addendum coverage, filters, order and response fields. The same 200-request/sec workload then completed every request, with substantial queueing.

After this change, all eight active benchmark statements in one database snapshot were scheme search queries. PostgreSQL used about 5.9 CPU cores in a nearby sample. This points to varied search traffic as the next performance area to investigate. The earlier 18.8 ms p95 came from four repeated search terms with a warm cache. The mixed results here give a better planning baseline for varied traffic.

## Capacity interpretation

Ten thousand users average 100 requests/sec when each sends one request every 100 seconds. The test sustained that rate without errors, but the search latency target still needs work. Doubling the frequency or the number of API calls per user action moves demand toward the 200-request/sec run, where queueing made responses take seconds. The 500-request/sec and burst results rule out signing off on those workloads on this setup.

Before raising the supported load, profile the search query with a representative name distribution and query mix, reduce its candidate-ranking cost, and cap queue growth under overload. Retest on the target PostgreSQL and API deployment with actual cache hit rates, ingress and ingestion traffic. Extra API replicas can increase pressure on the same database, so measure PostgreSQL headroom as part of each scale step.

## Replay and regression

The local setup and current image should be running. Create `registry_benchmark` once if it is absent. Use a disposable database separate from the application database.

```powershell
docker compose exec -T db createdb -U registry registry_benchmark
docker compose run --rm --no-deps -e DATABASE_URL=postgresql://registry:registry_dev_only@db:5432/registry_benchmark api sh -c 'npx prisma migrate deploy && node scripts/benchmark.ts && node scripts/load-10000.ts light && node scripts/load-10000.ts browse && node scripts/load-10000.ts peak && node scripts/load-10000.ts burst'
```

Each scenario prints aggregate JSON with per-route status counts, p50, p95, p99, latency from dispatch, and peak outstanding requests. The initial benchmark command seeds the corpus.

After the baseline load runs, Prisma validation and all three migrations succeeded against a fresh PostgreSQL database. The history checks covered type filtering, exclusion of another scheme's SID, shared SAI and stable page boundaries. See the [design document](design.pdf) for the architecture and scaling plan.

## 9 December 2026 update: varied search on real data

The synthetic numbers above are unchanged. A later measurement used the registry's own data after a live AMFI sync: **3,822 schemes and 16,415 plans**, one API process, no Redis cache, 200 to 300 varied queries per run (names, partial names and typos taken from stored schemes). The load generator and PostgreSQL shared one laptop.

| Change | Result |
| --- | --- |
| Query plan | On a catalogue this small the planner chose a sequential scan (about 40 ms, growing with the catalogue) over the trigram indexes (about 15 to 20 ms). Search now sets `enable_seqscan` off for its own transaction, so no database privileges are needed. |
| Sequential requests | p50 58 ms to 31 ms; p95 88 ms (target: under 150 ms). |
| 20 concurrent clients | p95 314 ms to 232 ms; throughput 93 to 142 requests/sec. The 150 ms target is still missed under concurrent uncached load on this hardware. |
| Larger database pool | Made it worse (p95 366 ms at 20 clients, 414 ms at 50), so the limit is CPU rather than connections. |

Next levers: keep Redis on (identical searches are cached for five seconds), add API replicas, and re-measure on the target PostgreSQL. The Postman collection and `scripts/smoke-live.mjs` report a quick sequential p95 against any deployment.
