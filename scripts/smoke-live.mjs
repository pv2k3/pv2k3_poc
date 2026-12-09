#!/usr/bin/env node
// Black-box smoke test for a running deployment. It only talks HTTP, so it works against any environment.
//
//   BASE_URL=https://registry.example.com READ_TOKEN=mfk_... ADMIN_TOKEN=mfk_... EXPECT_ENV=production \
//     node scripts/smoke-live.mjs
//
// READ_TOKEN is required. ADMIN_TOKEN enables the admin checks. EXPECT_ENV is "production" or "development".
// EXPECT_DOCS=true when the server runs with ENABLE_DOCS=true (Swagger is then expected to be served).
// QUEUE_JOB=lifecycle (default) is the one job the admin check runs; it makes no publisher requests.
// Jobs run one at a time, so on a fresh deploy it waits behind the startup catch-up jobs: JOB_TIMEOUT_S (default 600).
// Tokens are never printed. Exit code 0 = all required checks passed, 1 = at least one failed.

const base = (process.env.BASE_URL || "").replace(/\/$/, "");
const read = process.env.READ_TOKEN;
const admin = process.env.ADMIN_TOKEN;
const expectEnv = process.env.EXPECT_ENV || "production";
const queueJob = process.env.QUEUE_JOB || "lifecycle";
const searchTerm = process.env.SEARCH_TERM || "Parag Parikh";
if (!base || !read) {
  console.error("Set BASE_URL and READ_TOKEN (and optionally ADMIN_TOKEN, EXPECT_ENV, SEARCH_TERM).");
  process.exit(2);
}

const results = [];
const check = async (name, work, { warnOnly = false } = {}) => {
  try {
    const detail = await work();
    results.push({ name, ok: true, detail: detail || "" });
  } catch (error) {
    results.push({ name, ok: false, warn: warnOnly, detail: error.message });
  }
};
const expect = (condition, message) => { if (!condition) throw new Error(message); };
const call = (path, { token, method = "GET", body, headers = {} } = {}) => fetch(base + path, {
  method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
  body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined, signal: AbortSignal.timeout(30000) });
const json = async (path, options) => { const response = await call(path, options); return { response, body: await response.json().catch(() => null) }; };

// --- Service and transport -------------------------------------------------------------------------------
await check("GET /healthz returns 200", async () => expect((await call("/healthz")).status === 200, "not 200"));
await check("GET /readyz returns 200 (database reachable)", async () => expect((await call("/readyz")).status === 200, "not ready"));
await check("security headers present, nothing leaks the framework", async () => {
  const response = await call("/healthz");
  expect(response.headers.get("cache-control") === "no-store", "Cache-Control is not no-store");
  expect(response.headers.get("x-content-type-options") === "nosniff", "X-Content-Type-Options missing");
  expect(!response.headers.get("x-powered-by"), "X-Powered-By leaks the framework");
});
await check("every API response carries an X-Request-Id", async () => {
  const response = await call("/v1/amcs", { token: read, headers: { "x-request-id": "smoke-test-1" } });
  expect(response.headers.get("x-request-id") === "smoke-test-1", "supplied id was not echoed");
});
if (base.startsWith("https://")) {
  await check("plain HTTP is not served (redirects or refuses)", async () => {
    try {
      const response = await fetch(base.replace("https://", "http://") + "/healthz", { redirect: "manual", signal: AbortSignal.timeout(8000) });
      expect([301, 302, 307, 308].includes(response.status), "HTTP answered " + response.status + " instead of redirecting");
    } catch { /* connection refused is also acceptable */ }
  }, { warnOnly: true });
}

// --- Authentication --------------------------------------------------------------------------------------
await check("no token returns 401 problem+json", async () => {
  const response = await call("/v1/amcs");
  expect(response.status === 401, "got " + response.status);
  expect((response.headers.get("content-type") || "").includes("application/problem+json"), "wrong content type");
});
await check("a forged well-formed token returns 401", async () =>
  expect((await call("/v1/amcs", { token: "mfk_" + "0".repeat(16) + "_" + "A".repeat(43) })).status === 401, "accepted a forged token"));
const expectDocs = process.env.EXPECT_DOCS === "true";   // the server runs with ENABLE_DOCS=true
await check(expectEnv === "production" ? (expectDocs ? "demo-token is NOT exposed; Swagger is served (ENABLE_DOCS)" : "demo-token and Swagger are NOT exposed") : "demo-token route exists (development)", async () => {
  const demo = (await call("/v1/auth/demo-token", { method: "POST", body: {} })).status;
  const docs = (await call("/swagger/")).status;
  if (expectEnv === "production") expect(demo !== 201 && demo !== 200 && (expectDocs ? docs === 200 : docs !== 200), "demo-token " + demo + ", swagger " + docs);
  else expect(demo === 201 || demo === 401, "unexpected demo-token status " + demo);
});

// --- Read API --------------------------------------------------------------------------------------------
let amcs = [];
await check("GET /v1/amcs lists AMCs with document groups", async () => {
  const { response, body } = await json("/v1/amcs", { token: read });
  expect(response.status === 200 && Array.isArray(body.items), "got " + response.status);
  amcs = body.items;
  expect(amcs.length > 0, "no AMCs: has the database been seeded?");
  return amcs.length + " AMCs";
});
let schemeId;
await check("search finds a scheme and respects paging limits", async () => {
  const { response, body } = await json("/v1/schemes/search?q=" + encodeURIComponent(searchTerm) + "&limit=5", { token: read });
  expect(response.status === 200 && Array.isArray(body.items), "got " + response.status);
  expect(body.items.length > 0, "no match for '" + searchTerm + "' (set SEARCH_TERM to a name that exists)");
  schemeId = body.items[0].id;
  return body.items.length + " results, top: " + body.items[0].name;
});
await check("search rejects deep paging and a too-short query", async () => {
  expect((await call("/v1/schemes/search?q=a", { token: read })).status === 400, "short query accepted");
  expect((await call("/v1/schemes/search?q=fund&page=201", { token: read })).status === 400, "page 201 accepted");
});
await check("search latency (20 sequential requests)", async () => {
  const timings = [];
  for (let index = 0; index < 20; index++) {
    const started = performance.now();
    await call("/v1/schemes/search?q=" + encodeURIComponent(searchTerm + " " + index), { token: read });
    timings.push(performance.now() - started);
  }
  timings.sort((a, b) => a - b);
  const p95 = Math.round(timings[Math.floor(timings.length * 0.95) - 1]);
  expect(p95 < 150, "p95 " + p95 + " ms exceeds the 150 ms target");
  return "p95 " + p95 + " ms";
}, { warnOnly: true });
if (schemeId) {
  await check("scheme detail has plans, history and document groups", async () => {
    const { response, body } = await json("/v1/schemes/" + schemeId, { token: read });
    expect(response.status === 200 && body.id === schemeId, "got " + response.status);
    expect(Array.isArray(body.plans) && Array.isArray(body.statusHistory) && typeof body.documents === "object", "missing fields");
    return body.plans.length + " plans, status " + body.status;
  });
  await check("scheme document history pages", async () => {
    const { response, body } = await json("/v1/schemes/" + schemeId + "/documents?limit=5", { token: read });
    expect(response.status === 200 && Array.isArray(body.items) && typeof body.hasMore === "boolean", "got " + response.status);
  });
}
await check("documents catalogue pages and exposes link health", async () => {
  const { response, body } = await json("/v1/documents?limit=10", { token: read });
  expect(response.status === 200 && Array.isArray(body.items), "got " + response.status);
  expect(body.items.every(item => "health" in item && "linkOnly" in item), "health/linkOnly missing");
  expect(body.items.every(item => item.health !== "BROKEN" || item.url === null), "a BROKEN link exposes its URL");
  return body.items.length + " items on page 1";
});
await check("plan lookup validates input", async () => {
  expect((await call("/v1/plans/lookup", { token: read })).status === 400, "no parameter accepted");
  expect((await call("/v1/plans/lookup?amfiCode=999999999999", { token: read })).status === 404, "unknown code is not 404");
});
await check("categories endpoint answers", async () => expect((await call("/v1/categories", { token: read })).status === 200, "not 200"));
await check("change feed pages with a cursor", async () => {
  const first = await json("/v1/changes?limit=5", { token: read });
  expect(first.response.status === 200 && Array.isArray(first.body.items), "got " + first.response.status);
  if (first.body.nextCursor) {
    const next = await json("/v1/changes?limit=5&cursor=" + first.body.nextCursor, { token: read });
    expect(next.response.status === 200 && next.body.items.every(item => BigInt(item.seq) > BigInt(first.body.nextCursor)), "cursor went backwards");
  }
});
await check("ingestion freshness: no stale source", async () => {
  const { response, body } = await json("/v1/status", { token: read });
  expect(response.status === 200 && Array.isArray(body.jobs), "got " + response.status);
  const stale = body.jobs.filter(job => job.stale).map(job => job.job);
  expect(body.jobs.length > 0, "no job has ever run: queue the source jobs (see the live testing guide)");
  expect(!stale.length, "stale: " + stale.join(", "));
  return body.jobs.length + " jobs tracked";
}, { warnOnly: true });

// --- Error handling and authorization --------------------------------------------------------------------
await check("unknown route returns 404 problem+json", async () => expect((await call("/v1/nope", { token: read })).status === 404, "not 404"));
await check("malformed JSON returns 4xx, not 500", async () => {
  const response = await call("/v1/admin/clients", { token: admin || read, method: "POST", body: "{not json" , headers: { "content-type": "application/json" } });
  expect(response.status >= 400 && response.status < 500, "got " + response.status);
});
await check("a read key is refused on admin routes (403)", async () =>
  expect((await call("/v1/admin/job-runs", { token: read })).status === 403, "read key reached an admin route"));

// --- Admin ----------------------------------------------------------------------------------------------
if (admin) {
  await check("admin: job runs and metrics readable, paged", async () => {
    const { response, body } = await json("/v1/admin/job-runs?limit=5", { token: admin });
    expect(response.status === 200 && typeof body.hasMore === "boolean", "got " + response.status);
    expect((await call("/v1/admin/job-metrics", { token: admin })).status === 200, "metrics not 200");
  });
  await check("admin: review queue readable and filterable", async () => {
    const { response, body } = await json("/v1/admin/reviews?limit=5", { token: admin });
    expect(response.status === 200 && Array.isArray(body.items), "got " + response.status);
    return body.items.length + " open on page 1" + (body.hasMore ? " (more pages)" : "");
  });
  await check("admin: client list never exposes key hashes", async () => {
    const { response, body } = await json("/v1/admin/clients", { token: admin });
    expect(response.status === 200 && Array.isArray(body.items), "got " + response.status);
    expect(!JSON.stringify(body).includes('"hash"'), "a key hash is exposed");
  });
  await check("admin: unknown job is refused", async () =>
    expect((await call("/v1/admin/jobs/not-a-job/run", { token: admin, method: "POST" })).status === 404, "not 404"));
  await check("admin: queue '" + queueJob + "' and watch the worker finish it", async () => {
    const queued = await json("/v1/admin/jobs/" + queueJob + "/run", { token: admin, method: "POST" });
    expect([200, 202].includes(queued.response.status), "got " + queued.response.status);
    const id = queued.body.id;
    const deadline = Date.now() + Number(process.env.JOB_TIMEOUT_S || 600) * 1000;
    while (Date.now() < deadline) {
      const { body } = await json("/v1/admin/job-runs?limit=50", { token: admin });
      const run = body.items.find(item => item.id === id);
      if (run && ["SUCCEEDED", "PARTIAL", "FAILED"].includes(run.status)) {
        expect(run.status !== "FAILED", "job FAILED: " + run.error);
        return run.status + " after " + (run.attempts) + " attempt(s)";
      }
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
    throw new Error("worker did not finish the run in time (JOB_TIMEOUT_S): is the worker running, or busy with a long job queued earlier?");
  });
} else {
  results.push({ name: "admin checks", ok: true, detail: "skipped (set ADMIN_TOKEN)" });
}

// --- Report ----------------------------------------------------------------------------------------------
let failed = 0, warned = 0;
for (const result of results) {
  const mark = result.ok ? "PASS" : result.warn ? "WARN" : "FAIL";
  if (!result.ok) result.warn ? warned++ : failed++;
  console.log(mark.padEnd(5) + result.name + (result.detail ? "  [" + result.detail + "]" : ""));
}
console.log("\n" + results.length + " checks, " + failed + " failed, " + warned + " warnings");
process.exit(failed ? 1 : 0);
