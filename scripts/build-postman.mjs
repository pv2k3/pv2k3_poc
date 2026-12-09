#!/usr/bin/env node
// Generates the Postman collection and environment in docs/postman/ from one compact description.
//   node scripts/build-postman.mjs
// Run the result with Newman, or import both files into Postman. See docs/testing.md.
import { mkdirSync, writeFileSync } from "node:fs";

const out = "docs/postman";
mkdirSync(out, { recursive: true });

// ----- small helpers -------------------------------------------------------------------------------------------
const lines = (text) => text.trim().split("\n").map(line => line.replace(/^ {6}/, ""));
const event = (listen, text) => ({ listen, script: { type: "text/javascript", exec: lines(text) } });
const bearer = (variable) => ({ type: "bearer", bearer: [{ key: "token", value: "{{" + variable + "}}", type: "string" }] });
const guardWrites = `
      if (pm.environment.get("allowWrites") !== "true") { pm.execution.skipRequest(); }
`;
const suffix = `
      if (!pm.collectionVariables.get("suffix")) { pm.collectionVariables.set("suffix", Date.now().toString(36)); }
`;
const today = `
      pm.collectionVariables.set("today", new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }));
`;

/**
 * request(name, method, path, options)
 *   auth:   "read" (default) | "admin" | "none" | "reader" (the client created in the clients folder)
 *   query:  object of query parameters (values may contain {{variables}})
 *   body:   object (sent as JSON) or a raw string with rawBody: true
 *   pre:    pre-request script, tests: test script, writes: true to skip when allowWrites is not "true"
 */
function request(name, method, path, o = {}) {
  const query = Object.entries(o.query || {}).map(([key, value]) => ({ key, value: String(value) }));
  const qs = query.length ? "?" + query.map(q => q.key + "=" + q.value).join("&") : "";
  const raw = "{{baseUrl}}" + path + qs;
  const item = {
    name,
    request: {
      method,
      header: [
        ...(o.body !== undefined ? [{ key: "Content-Type", value: o.contentType || "application/json" }] : []),
        ...(o.headers || []),
      ],
      url: { raw, host: ["{{baseUrl}}"], path: path.split("/").filter(Boolean), ...(query.length ? { query } : {}) },
      ...(o.description ? { description: o.description } : {}),
    },
    event: [],
  };
  const auth = o.auth || "read";
  item.request.auth = auth === "none" ? { type: "noauth" } : bearer({ read: "readToken", admin: "adminToken", reader: "readerToken" }[auth]);
  if (o.body !== undefined) {
    item.request.body = { mode: "raw", raw: o.rawBody ? o.body : JSON.stringify(o.body, null, 2), options: { raw: { language: o.rawBody ? "text" : "json" } } };
  }
  const pre = (o.writes ? guardWrites : "") + (o.pre || "");
  if (pre.trim()) item.event.push(event("prerequest", pre));
  if (o.tests) item.event.push(event("test", o.tests));
  if (!item.event.length) delete item.event;
  return item;
}
const folder = (name, description, item) => ({ name, description, item });

const isProblem = `
      pm.test("Error body is application/problem+json", () => pm.expect(pm.response.headers.get("Content-Type") || "").to.include("application/problem+json"));
`;
const status = (...codes) => `
      pm.test("Status is ${codes.join(" or ")}", () => pm.expect([${codes.join(", ")}]).to.include(pm.response.code));
`;

// ----- 0. service ------------------------------------------------------------------------------------------------
const service = folder("0 Service and environment",
  "Checks that need no key. The deployment variable (development or production) decides what the demo-token and documentation routes should do.", [
  request("Health: process is alive", "GET", "/healthz", { auth: "none", tests: status(200) + `
      pm.test("Body says ok", () => pm.expect(pm.response.json().status).to.eql("ok"));
      pm.test("Security headers", () => {
        pm.expect(pm.response.headers.get("Cache-Control")).to.eql("no-store");
        pm.expect(pm.response.headers.get("X-Content-Type-Options")).to.eql("nosniff");
        pm.expect(pm.response.headers.get("X-Powered-By")).to.be.undefined;
      });` }),
  request("Readiness: database reachable", "GET", "/readyz", { auth: "none", tests: status(200) + `
      pm.test("Body says ready", () => pm.expect(pm.response.json().status).to.eql("ready"));` }),
  request("Request id is echoed", "GET", "/healthz", { auth: "none", headers: [{ key: "X-Request-Id", value: "postman-trace-1" }], tests: `
      pm.test("X-Request-Id is returned unchanged", () => pm.expect(pm.response.headers.get("X-Request-Id")).to.eql("postman-trace-1"));` }),
  request("Demo token (development only)", "POST", "/v1/auth/demo-token", { auth: "none", body: {}, tests: `
      const dev = pm.environment.get("deployment") === "development";
      pm.test(dev ? "Development issues a one-hour read token" : "Production issues no token (the route does not exist; without a key the answer is 401)", () => {
        if (dev) { pm.expect(pm.response.code).to.eql(201); pm.expect(pm.response.json().token).to.match(/^mfk_/); }
        else { pm.expect([401, 404]).to.include(pm.response.code); pm.expect(pm.response.text()).to.not.include("mfk_"); }
      });` }),
  request("Login with a wrong password is rejected", "POST", "/v1/auth/login", { auth: "none", body: { email: "nobody@example.com", password: "wrong-password", role: "user" }, tests: status(401) + `
      pm.test("No token is issued", () => pm.expect(pm.response.text()).to.not.include("mfk_"));` }),
  request("Login as user (email and password)", "POST", "/v1/auth/login", { auth: "none",
    body: { email: "{{userEmail}}", password: "{{userPassword}}", role: "user" }, tests: `
      pm.test("Issues a one-hour read token, or skip when userEmail is not set", () => {
        if (!pm.environment.get("userEmail")) return;
        pm.expect(pm.response.code).to.eql(200);
        pm.expect(pm.response.json().token).to.match(/^mfk_/);
        pm.environment.set("readToken", pm.response.json().token);
      });` }),
  request("Login as admin (email and password)", "POST", "/v1/auth/login", { auth: "none",
    body: { email: "{{adminEmail}}", password: "{{adminPassword}}", role: "admin" }, tests: `
      pm.test("Issues a one-hour admin token, or skip when adminEmail is not set", () => {
        if (!pm.environment.get("adminEmail")) return;
        pm.expect(pm.response.code).to.eql(200);
        pm.expect(pm.response.json().token).to.match(/^mfk_/);
        pm.environment.set("adminToken", pm.response.json().token);
      });` }),
  request("Swagger page", "GET", "/swagger/", { auth: "none", tests: `
      const on = pm.environment.get("deployment") === "development" || pm.environment.get("docsEnabled") === "true";
      pm.test(on ? "Documentation page is served" : "Documentation page is off", () => pm.expect(pm.response.code).to.eql(on ? 200 : 404));` }),
  request("OpenAPI document", "GET", "/openapi.json", { auth: "none", tests: `
      const on = pm.environment.get("deployment") === "development" || pm.environment.get("docsEnabled") === "true";
      pm.test(on ? "Spec lists the registry endpoints" : "Spec is not served", () => {
        pm.expect(pm.response.code).to.eql(on ? 200 : 404);
        if (on) { const paths = Object.keys(pm.response.json().paths); ["/v1/schemes/search", "/v1/plans/lookup", "/v1/status", "/v1/admin/amcs"].forEach(p => pm.expect(paths).to.include(p)); }
      });` }),
]);

// ----- 1. authentication and request validation ---------------------------------------------------------------------
const auth = folder("1 Authentication and validation",
  "Negative cases: missing, forged and under-privileged keys, and malformed input. None of them may return a 5xx.", [
  request("No key is rejected", "GET", "/v1/amcs", { auth: "none", tests: status(401) + isProblem }),
  request("Forged key is rejected", "GET", "/v1/amcs", { auth: "none", headers: [{ key: "Authorization", value: "Bearer mfk_0000000000000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }], tests: status(401) + isProblem }),
  request("Read key cannot use admin routes", "GET", "/v1/admin/job-runs", { tests: status(403) + isProblem }),
  request("Unknown route", "GET", "/v1/does-not-exist", { tests: status(404) + isProblem }),
  request("Malformed JSON body", "POST", "/v1/admin/clients", { auth: "admin", body: "{not json", rawBody: true, tests: `
      pm.test("Client error, not a server error", () => pm.expect(pm.response.code).to.be.within(400, 499));` }),
  request("Body over 32 KB", "POST", "/v1/admin/clients", { auth: "admin", body: "{{bigBody}}", rawBody: true, pre: `
      pm.collectionVariables.set("bigBody", JSON.stringify({ name: "x".repeat(33000), scope: "read" }));`, tests: status(413) + isProblem }),
  request("Wrong content type", "POST", "/v1/admin/amcs", { auth: "admin", body: '{"name":"Text Plain AMC"}', rawBody: true, contentType: "text/plain", tests: `
      pm.test("Rejected as a client error", () => pm.expect(pm.response.code).to.be.within(400, 499));` }),
  request("Scheme id must be a UUID", "GET", "/v1/schemes/not-a-uuid", { tests: status(400) + isProblem }),
  request("Search: query too short", "GET", "/v1/schemes/search", { query: { q: "a" }, tests: status(400) + isProblem }),
  request("Search: whitespace only", "GET", "/v1/schemes/search", { query: { q: "%20%20%20" }, tests: status(400) }),
  request("Search: limit 0", "GET", "/v1/schemes/search", { query: { q: "axis", limit: 0 }, tests: status(400) }),
  request("Search: limit above 50", "GET", "/v1/schemes/search", { query: { q: "axis", limit: 51 }, tests: status(400) }),
  request("Search: page above 200", "GET", "/v1/schemes/search", { query: { q: "axis", page: 201 }, tests: status(400) }),
  request("Search: unknown status", "GET", "/v1/schemes/search", { query: { q: "axis", status: "BOGUS" }, tests: status(400) }),
  request("Search: repeated q parameter", "GET", "/v1/schemes/search?q=ab&q=cd", { tests: status(400) }),
  request("Search: NUL byte is a 400, not a 500", "GET", "/v1/schemes/search", { query: { q: "ab%00cd" }, tests: status(400) + isProblem }),
  request("Search: SQL metacharacters are harmless", "GET", "/v1/schemes/search", { query: { q: "%27%3B%20drop%20table%20%22Scheme%22%3B--" }, tests: status(200) + `
      pm.test("No results, no error", () => pm.expect(pm.response.json().items).to.be.an("array"));` }),
  request("Changes: cursor must be digits", "GET", "/v1/changes", { query: { cursor: "abc" }, tests: status(400) }),
  request("Changes: since needs a timezone offset", "GET", "/v1/changes", { query: { since: "2026-01-01T00:00:00" }, tests: status(400) }),
  request("Documents: unknown type", "GET", "/v1/documents", { query: { type: "BOGUS" }, tests: status(400) }),
]);

// ----- 2. reads -------------------------------------------------------------------------------------------------------
const reads = folder("2 Registry reads",
  "Read-only calls. Search sets schemeId and amcId for the rest of the folder. Set knownAmfiCode in the environment to also exercise the plan lookup success path.", [
  request("Search by name", "GET", "/v1/schemes/search", { query: { q: "{{searchTerm}}", limit: 5 }, tests: status(200) + `
      const body = pm.response.json();
      pm.test("Paged envelope", () => { pm.expect(body.items).to.be.an("array"); pm.expect(body.page).to.eql(1); pm.expect(body.hasMore).to.be.a("boolean"); });
      pm.test("Search term found something (set searchTerm to a name that exists)", () => pm.expect(body.items.length).to.be.above(0));
      pm.test("Each hit has id, name, status, AMC and score", () => body.items.forEach(i => ["id", "name", "status", "amcId", "amcName", "score"].forEach(k => pm.expect(i).to.have.property(k))));
      if (body.items.length) { pm.collectionVariables.set("schemeId", body.items[0].id); pm.collectionVariables.set("amcId", body.items[0].amcId); }` }),
  request("Search: abbreviation expands (pru)", "GET", "/v1/schemes/search", { query: { q: "pru", limit: 5 }, tests: status(200) + `
      pm.test("Envelope returned", () => pm.expect(pm.response.json().items).to.be.an("array"));` }),
  request("Search: filter by AMC", "GET", "/v1/schemes/search", { query: { q: "{{searchTerm}}", amc: "{{amcId}}", limit: 10 }, tests: status(200) + `
      pm.test("Every hit belongs to that AMC", () => pm.response.json().items.forEach(i => pm.expect(i.amcId).to.eql(pm.collectionVariables.get("amcId"))));` }),
  request("Search: filter by status", "GET", "/v1/schemes/search", { query: { q: "{{searchTerm}}", status: "ACTIVE", limit: 10 }, tests: status(200) + `
      pm.test("Every hit is ACTIVE", () => pm.response.json().items.forEach(i => pm.expect(i.status).to.eql("ACTIVE")));` }),
  request("Search: second page", "GET", "/v1/schemes/search", { query: { q: "{{searchTerm}}", limit: 1, page: 2 }, tests: status(200) + `
      pm.test("Page number is echoed", () => pm.expect(pm.response.json().page).to.eql(2));` }),
  request("Scheme detail", "GET", "/v1/schemes/{{schemeId}}", { tests: status(200) + `
      const s = pm.response.json();
      pm.test("Scheme with AMC, plans, history and grouped documents", () => {
        pm.expect(s.id).to.eql(pm.collectionVariables.get("schemeId"));
        ["name", "status", "amc", "plans", "aliases", "statusHistory", "documents", "historical"].forEach(k => pm.expect(s).to.have.property(k));
        pm.expect(s.plans).to.be.an("array"); pm.expect(s.documents).to.be.an("object");
      });
      pm.test("Plans carry type, option and active flag", () => s.plans.forEach(p => ["name", "planType", "option", "active"].forEach(k => pm.expect(p).to.have.property(k))));` }),
  request("Scheme detail, following a merger", "GET", "/v1/schemes/{{schemeId}}", { query: { follow: "true" }, tests: status(200) }),
  request("Scheme detail: unknown id", "GET", "/v1/schemes/00000000-0000-0000-0000-000000000000", { tests: status(404) + isProblem }),
  request("Scheme document history", "GET", "/v1/schemes/{{schemeId}}/documents", { query: { limit: 5 }, tests: status(200) + `
      const b = pm.response.json();
      pm.test("Paged versions with health and linkOnly", () => {
        pm.expect(b.items).to.be.an("array"); pm.expect(b.hasMore).to.be.a("boolean");
        b.items.forEach(i => { pm.expect(i).to.have.property("health"); pm.expect(i.linkOnly).to.be.a("boolean"); if (i.health === "BROKEN") pm.expect(i.url).to.be.null; });
      });` }),
  request("List AMCs with latest factsheets", "GET", "/v1/amcs", { tests: status(200) + `
      const items = pm.response.json().items;
      pm.test("AMCs with document groups", () => { pm.expect(items).to.be.an("array").that.is.not.empty; items.forEach(a => { pm.expect(a).to.have.property("sourceKey"); pm.expect(a.documents).to.be.an("object"); }); });
      pm.test("Only the latest factsheet month per AMC", () => items.forEach(a => { const f = (a.documents.FACTSHEET || []); const months = new Set(f.map(x => String(x.period).slice(0, 7))); pm.expect(months.size).to.be.at.most(1); }));` }),
  request("Browse every stored document version", "GET", "/v1/documents", { query: { limit: 10 }, tests: status(200) + `
      const b = pm.response.json();
      pm.test("Paged, with AMC name and link health", () => { pm.expect(b.items).to.be.an("array"); b.items.forEach(i => { ["documentId", "type", "draft", "amcName", "health", "linkOnly"].forEach(k => pm.expect(i).to.have.property(k)); }); });
      pm.test("A broken link never exposes its URL", () => b.items.filter(i => i.health === "BROKEN").forEach(i => pm.expect(i.url).to.be.null));` }),
  request("Browse: factsheets only", "GET", "/v1/documents", { query: { type: "FACTSHEET", limit: 10 }, tests: status(200) + `
      pm.test("Only factsheets", () => pm.response.json().items.forEach(i => pm.expect(i.type).to.eql("FACTSHEET")));` }),
  request("Browse: drafts only", "GET", "/v1/documents", { query: { draft: "true", limit: 10 }, tests: status(200) + `
      pm.test("Only drafts", () => pm.response.json().items.forEach(i => pm.expect(i.draft).to.eql(true)));` }),
  request("Categories", "GET", "/v1/categories", { tests: status(200) + `
      pm.test("Category strings with scheme counts", () => pm.response.json().items.forEach(c => { pm.expect(c.category).to.be.a("string"); pm.expect(c.schemes).to.be.a("number"); }));` }),
  request("Plan lookup: needs exactly one identifier", "GET", "/v1/plans/lookup", { tests: status(400) }),
  request("Plan lookup: both identifiers is rejected", "GET", "/v1/plans/lookup", { query: { isin: "INF209K01165", amfiCode: "1" }, tests: status(400) }),
  request("Plan lookup: malformed ISIN", "GET", "/v1/plans/lookup", { query: { isin: "NOT-AN-ISIN" }, tests: status(400) }),
  request("Plan lookup: unknown AMFI code", "GET", "/v1/plans/lookup", { query: { amfiCode: "999999999999" }, tests: status(404) + isProblem }),
  request("Plan lookup: known AMFI code", "GET", "/v1/plans/lookup", { query: { amfiCode: "{{knownAmfiCode}}" }, pre: `
      if (!pm.environment.get("knownAmfiCode")) { pm.execution.skipRequest(); }`, tests: status(200) + `
      const b = pm.response.json();
      pm.test("Plan and its scheme", () => { pm.expect(b.plan).to.have.property("planType"); pm.expect(b.plan).to.have.property("option"); pm.expect(b.scheme).to.have.property("id"); pm.expect(b.scheme).to.have.property("amcName"); });` }),
  request("Changes: first page", "GET", "/v1/changes", { query: { limit: 5 }, tests: status(200) + `
      const b = pm.response.json();
      pm.test("Items with sequence numbers and a cursor", () => { pm.expect(b.items).to.be.an("array"); b.items.forEach(i => pm.expect(i.seq).to.match(/^\\d+$/)); pm.expect(b.hasMore).to.be.a("boolean"); });
      pm.collectionVariables.set("changeCursor", b.nextCursor || "");` }),
  request("Changes: continue from the cursor", "GET", "/v1/changes", { query: { cursor: "{{changeCursor}}", limit: 5 }, pre: `
      if (!pm.collectionVariables.get("changeCursor")) { pm.execution.skipRequest(); }`, tests: status(200) + `
      const cursor = BigInt(pm.collectionVariables.get("changeCursor"));
      pm.test("Only newer entries", () => pm.response.json().items.forEach(i => pm.expect(BigInt(i.seq) > cursor).to.be.true));` }),
  request("Ingestion freshness", "GET", "/v1/status", { tests: status(200) + `
      const b = pm.response.json();
      pm.test("Every tracked job reports its freshness window", () => { pm.expect(b.jobs).to.be.an("array"); b.jobs.forEach(j => { pm.expect(j.maxAgeHours).to.be.a("number"); pm.expect(j.stale).to.be.a("boolean"); }); });
      pm.test("No stale source (informational on a brand-new deployment)", () => pm.expect(b.jobs.filter(j => j.stale).map(j => j.job)).to.eql([]));` }),
]);

// ----- 3. admin: jobs and reviews ---------------------------------------------------------------------------------------
const jobs = folder("3 Admin: jobs and review queue",
  "Queues the lifecycle job (it makes no publisher requests) and waits for the worker. Reads job runs, metrics and the review queue.", [
  request("Queue the lifecycle job", "POST", "/v1/admin/jobs/lifecycle/run", { auth: "admin", tests: status(200, 202) + `
      const run = pm.response.json();
      pm.test("Run record with an id", () => { pm.expect(run.id).to.be.a("string"); pm.expect(run.name).to.eql("lifecycle"); });
      pm.collectionVariables.set("jobRunId", run.id); pm.collectionVariables.set("pollTries", "0");` }),
  request("Queue it again: the waiting run is returned", "POST", "/v1/admin/jobs/lifecycle/run", { auth: "admin", tests: status(200, 202) + `
      pm.test("Run record returned", () => pm.expect(pm.response.json().name).to.eql("lifecycle"));` }),
  request("Wait for the worker to finish the run", "GET", "/v1/admin/job-runs", { auth: "admin", query: { limit: 50, page: 1 }, tests: status(200) + `
      const b = pm.response.json(); const id = pm.collectionVariables.get("jobRunId");
      pm.test("Paged envelope", () => { pm.expect(b.items).to.be.an("array"); pm.expect(b.hasMore).to.be.a("boolean"); });
      const run = b.items.find(i => i.id === id);
      const tries = Number(pm.collectionVariables.get("pollTries") || 0);
      if (run && ["SUCCEEDED", "PARTIAL", "FAILED"].includes(run.status)) {
        pm.test("The lifecycle run finished without failing", () => pm.expect(run.status).to.not.eql("FAILED"));
      } else if (tries < 30) {
        pm.collectionVariables.set("pollTries", String(tries + 1));
        setTimeout(() => postman.setNextRequest(pm.info.requestName), 3000);
      } else {
        pm.test("Worker finished the run within about 90 s (is the worker running?)", () => pm.expect.fail("run " + id + " is still " + (run ? run.status : "not listed")));
      }` }),
  request("Unknown job name", "POST", "/v1/admin/jobs/not-a-job/run", { auth: "admin", tests: status(404) + isProblem }),
  request("Job metrics, seven days", "GET", "/v1/admin/job-metrics", { auth: "admin", tests: status(200) + `
      const b = pm.response.json();
      pm.test("Window and per-job counts", () => { pm.expect(b.windowDays).to.eql(7); pm.expect(b.items).to.be.an("array"); });` }),
  request("Open reviews", "GET", "/v1/admin/reviews", { auth: "admin", query: { limit: 5 }, tests: status(200) + `
      const b = pm.response.json();
      pm.test("Paged envelope", () => { pm.expect(b.items).to.be.an("array"); pm.expect(b.page).to.eql(1); pm.expect(b.hasMore).to.be.a("boolean"); });
      pm.test("Open reviews are unresolved", () => b.items.forEach(i => pm.expect(i.resolvedAt).to.be.null));
      pm.collectionVariables.set("reviewReason", b.items.length ? b.items[0].reason : "");` }),
  request("Open reviews filtered by reason", "GET", "/v1/admin/reviews", { auth: "admin", query: { reason: "{{reviewReason}}", limit: 5 }, pre: `
      if (!pm.collectionVariables.get("reviewReason")) { pm.execution.skipRequest(); }`, tests: status(200) + `
      pm.test("Only that reason", () => pm.response.json().items.forEach(i => pm.expect(i.reason).to.eql(pm.collectionVariables.get("reviewReason"))));` }),
  request("Review: unknown id", "POST", "/v1/admin/reviews/00000000-0000-0000-0000-000000000000", { auth: "admin", body: { decision: "dismiss" }, writes: true, tests: status(404) + isProblem }),
  request("Review: link needs document, scheme and evidence", "POST", "/v1/admin/reviews/00000000-0000-0000-0000-000000000000", { auth: "admin", body: { decision: "link" }, writes: true, tests: `
      pm.test("Rejected (400 for the body, or 404 for the review)", () => pm.expect([400, 404]).to.include(pm.response.code));` }),
]);

// ----- 4. admin writes: catalogue ----------------------------------------------------------------------------------------
const catalogue = folder("4 Admin: AMCs and schemes (writes)",
  "Creates sample AMCs and schemes named with a unique suffix. Needs allowWrites=true in the environment; run it on a disposable or test database.", [
  request("Create an AMC", "POST", "/v1/admin/amcs", { auth: "admin", writes: true, pre: suffix, body: { name: "Postman Test {{suffix}} Mutual Fund" }, tests: status(201) + `
      const a = pm.response.json();
      pm.test("AMC with id, name and derived key", () => { pm.expect(a.id).to.be.a("string"); pm.expect(a.sourceKey).to.be.a("string").that.is.not.empty; });
      pm.collectionVariables.set("newAmcId", a.id);` }),
  request("Create the same AMC again", "POST", "/v1/admin/amcs", { auth: "admin", writes: true, body: { name: "Postman Test {{suffix}} Mutual Fund" }, tests: status(409) + isProblem }),
  request("AMC name with no usable key", "POST", "/v1/admin/amcs", { auth: "admin", writes: true, body: { name: "!!!" }, tests: status(400) }),
  request("Create a second AMC (to merge later)", "POST", "/v1/admin/amcs", { auth: "admin", writes: true, body: { name: "Postman Legacy {{suffix}} Mutual Fund" }, tests: status(201) + `
      pm.collectionVariables.set("legacyAmcId", pm.response.json().id);` }),
  request("Add a former name to an AMC", "POST", "/v1/admin/amcs/{{newAmcId}}/aliases", { auth: "admin", writes: true, body: { name: "Postman Former {{suffix}} AMC" }, tests: status(201) + `
      pm.test("Alias recorded", () => pm.expect(pm.response.json().name).to.include("Postman Former"));` }),
  request("Alias for an unknown AMC", "POST", "/v1/admin/amcs/00000000-0000-0000-0000-000000000000/aliases", { auth: "admin", writes: true, body: { name: "Nobody AMC" }, tests: status(404) }),
  request("Create a scheme", "POST", "/v1/admin/schemes", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", name: "Postman Flexi Cap Fund {{suffix}}", category: "Equity Scheme - Postman Test", status: "INACTIVE", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html", aliases: ["Postman Flexi Alias {{suffix}}"] }, tests: status(201) + `
      const s = pm.response.json();
      pm.test("New INACTIVE scheme", () => { pm.expect(s.status).to.eql("INACTIVE"); pm.expect(s.amcId).to.eql(pm.collectionVariables.get("newAmcId")); });
      pm.collectionVariables.set("schemeA", s.id);` }),
  request("Create a scheme whose alias already exists", "POST", "/v1/admin/schemes", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", name: "Postman Flexi Alias {{suffix}}", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html" }, tests: status(409) + isProblem }),
  request("Create a scheme for an unknown AMC", "POST", "/v1/admin/schemes", { auth: "admin", writes: true, body: { amcId: "00000000-0000-0000-0000-000000000000", name: "Ghost Fund", evidenceUrl: "https://www.sebi.gov.in/legal/x.html" }, tests: status(404) }),
  request("Scheme: evidence must be https", "POST", "/v1/admin/schemes", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", name: "Insecure Evidence Fund", evidenceUrl: "http://example.com/x" }, tests: status(400) }),
  request("Create a second scheme (ACTIVE, the merger successor)", "POST", "/v1/admin/schemes", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", name: "Postman Successor Fund {{suffix}}", status: "ACTIVE", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html" }, tests: status(201) + `
      pm.collectionVariables.set("schemeB", pm.response.json().id);` }),
  request("Create a duplicate placeholder scheme", "POST", "/v1/admin/schemes", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", name: "Postman Placeholder Fund {{suffix}}", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html" }, tests: status(201) + `
      pm.collectionVariables.set("schemeC", pm.response.json().id);` }),
  request("Rename a scheme", "PATCH", "/v1/admin/schemes/{{schemeA}}", { auth: "admin", writes: true, body: { name: "Postman Flexi Cap Fund {{suffix}} (renamed)", category: "Equity Scheme - Postman Renamed", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html" }, tests: status(200) + `
      pm.test("New name and category", () => { const s = pm.response.json(); pm.expect(s.name).to.include("(renamed)"); pm.expect(s.category).to.eql("Equity Scheme - Postman Renamed"); });` }),
  request("The old name is kept as an alias", "GET", "/v1/schemes/{{schemeA}}", { writes: true, tests: status(200) + `
      const s = pm.response.json();
      pm.test("Old name is an alias", () => pm.expect(s.aliases.map(a => a.name)).to.include("Postman Flexi Cap Fund " + pm.collectionVariables.get("suffix")));` }),
  request("Rename: nothing to change", "PATCH", "/v1/admin/schemes/{{schemeA}}", { auth: "admin", writes: true, body: { evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html" }, tests: status(400) }),
  request("Search finds the renamed scheme by its old name", "GET", "/v1/schemes/search", { writes: true, query: { q: "Postman Flexi Cap Fund {{suffix}}", limit: 5 }, tests: status(200) + `
      pm.test("Found through the alias", () => pm.expect(pm.response.json().items.map(i => i.id)).to.include(pm.collectionVariables.get("schemeA")));` }),
  request("Merge the placeholder into the survivor", "POST", "/v1/admin/schemes/{{schemeC}}/merge", { auth: "admin", writes: true, body: { intoId: "{{schemeA}}" }, tests: status(200) + `
      pm.test("Survivor returned", () => pm.expect(pm.response.json().schemeId).to.eql(pm.collectionVariables.get("schemeA")));` }),
  request("The merged duplicate is gone", "GET", "/v1/schemes/{{schemeC}}", { writes: true, tests: status(404) }),
  request("Merge a scheme into itself", "POST", "/v1/admin/schemes/{{schemeA}}/merge", { auth: "admin", writes: true, body: { intoId: "{{schemeA}}" }, tests: status(409) }),
  request("Scheme under the legacy AMC", "POST", "/v1/admin/schemes", { auth: "admin", writes: true, body: { amcId: "{{legacyAmcId}}", name: "Postman Legacy Scheme {{suffix}}", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html" }, tests: status(201) + `
      pm.collectionVariables.set("legacySchemeId", pm.response.json().id);` }),
  request("Merging schemes across AMCs is refused", "POST", "/v1/admin/schemes/{{legacySchemeId}}/merge", { auth: "admin", writes: true, body: { intoId: "{{schemeA}}" }, tests: status(409) }),
  request("Merge the legacy AMC into the new one", "POST", "/v1/admin/amcs/{{legacyAmcId}}/merge", { auth: "admin", writes: true, body: { intoId: "{{newAmcId}}" }, tests: status(200) + `
      const m = pm.response.json();
      pm.test("Its scheme moved", () => { pm.expect(m.movedSchemes).to.eql(1); pm.expect(m.amcId).to.eql(pm.collectionVariables.get("newAmcId")); });` }),
  request("The moved scheme now belongs to the surviving AMC", "GET", "/v1/schemes/{{legacySchemeId}}", { writes: true, tests: status(200) + `
      pm.test("New AMC", () => pm.expect(pm.response.json().amcId).to.eql(pm.collectionVariables.get("newAmcId")));` }),
  request("Merge an AMC into itself", "POST", "/v1/admin/amcs/{{newAmcId}}/merge", { auth: "admin", writes: true, body: { intoId: "{{newAmcId}}" }, tests: status(409) }),
]);

// ----- 5. admin writes: lifecycle --------------------------------------------------------------------------------------
const lifecycle = folder("5 Admin: lifecycle (writes)",
  "Moves the schemes created above through valid and invalid status changes. Run folder 4 first.", [
  request("Promote with a recent NAV", "POST", "/v1/admin/schemes/{{schemeA}}/lifecycle", { auth: "admin", writes: true, pre: today, body: { evidence: "recent_nav", effective: "{{today}}", evidenceUrl: "https://www.amfiindia.com/otherdata/scheme-details" }, tests: status(200) + `
      pm.test("Now ACTIVE", () => pm.expect(pm.response.json().status).to.eql("ACTIVE"));` }),
  request("The status history records the change", "GET", "/v1/schemes/{{schemeA}}", { writes: true, tests: status(200) + `
      pm.test("The last change is INACTIVE to ACTIVE (a merged placeholder's earlier history is kept before it)", () => { const h = pm.response.json().statusHistory; pm.expect(h.at(-1).current).to.eql("ACTIVE"); pm.expect(h.at(-1).previous).to.eql("INACTIVE"); });` }),
  request("Effective date in the future", "POST", "/v1/admin/schemes/{{schemeA}}/lifecycle", { auth: "admin", writes: true, body: { evidence: "confirmed_merger", effective: "2999-01-01", evidenceUrl: "https://www.sebi.gov.in/legal/x.html", successorId: "{{schemeB}}" }, tests: status(409) + isProblem }),
  request("Transition not allowed from ACTIVE", "POST", "/v1/admin/schemes/{{schemeA}}/lifecycle", { auth: "admin", writes: true, body: { evidence: "nfo_open_date_reached", effective: "{{today}}", evidenceUrl: "https://www.sebi.gov.in/legal/x.html" }, tests: status(409) }),
  request("NFO dates in the wrong order", "POST", "/v1/admin/schemes/{{schemeA}}/lifecycle", { auth: "admin", writes: true, body: { effective: "{{today}}", evidenceUrl: "https://www.sebi.gov.in/legal/x.html", nfoOpen: "2030-06-02", nfoClose: "2030-06-01" }, tests: status(409) }),
  request("A merger needs a successor", "POST", "/v1/admin/schemes/{{schemeA}}/lifecycle", { auth: "admin", writes: true, body: { evidence: "confirmed_merger", effective: "{{today}}", evidenceUrl: "https://www.sebi.gov.in/legal/x.html" }, tests: status(409) }),
  request("A successor only applies to a merger", "POST", "/v1/admin/schemes/{{schemeB}}/lifecycle", { auth: "admin", writes: true, body: { evidence: "trustee_wind_up_notice", effective: "{{today}}", evidenceUrl: "https://www.sebi.gov.in/legal/x.html", successorId: "{{schemeA}}" }, tests: status(409) }),
  request("Unknown evidence value", "POST", "/v1/admin/schemes/{{schemeA}}/lifecycle", { auth: "admin", writes: true, body: { evidence: "because_i_said_so", effective: "{{today}}", evidenceUrl: "https://www.sebi.gov.in/legal/x.html" }, tests: status(400) }),
  request("Merge the scheme into its successor", "POST", "/v1/admin/schemes/{{schemeA}}/lifecycle", { auth: "admin", writes: true, body: { evidence: "confirmed_merger", effective: "{{today}}", evidenceUrl: "https://www.sebi.gov.in/legal/x.html", successorId: "{{schemeB}}" }, tests: status(200) + `
      const s = pm.response.json();
      pm.test("MERGED with the successor recorded", () => { pm.expect(s.status).to.eql("MERGED"); pm.expect(s.successorId).to.eql(pm.collectionVariables.get("schemeB")); });` }),
  request("Reading the merged scheme marks it historical", "GET", "/v1/schemes/{{schemeA}}", { writes: true, tests: status(200) + `
      pm.test("Historical", () => pm.expect(pm.response.json().historical).to.eql(true));` }),
  request("follow=true lands on the successor", "GET", "/v1/schemes/{{schemeA}}", { writes: true, query: { follow: "true" }, tests: status(200) + `
      pm.test("Successor returned", () => pm.expect(pm.response.json().id).to.eql(pm.collectionVariables.get("schemeB")));` }),
  request("A merged scheme cannot change again", "POST", "/v1/admin/schemes/{{schemeA}}/lifecycle", { auth: "admin", writes: true, body: { evidence: "recent_nav", effective: "{{today}}", evidenceUrl: "https://www.sebi.gov.in/legal/x.html" }, tests: status(409) }),
]);

// ----- 6. admin writes: documents ---------------------------------------------------------------------------------------
const docs = folder("6 Admin: official document links (writes)",
  "Records links to official PDFs with evidence, and checks the validation rules. Run folder 4 first.", [
  request("Record a KIM for a scheme", "POST", "/v1/admin/documents", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", type: "KIM", title: "Postman KIM {{suffix}}", url: "https://www.sebi.gov.in/sebi_data/attachdocs/postman-{{suffix}}.pdf", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html", schemeIds: ["{{schemeB}}"] }, tests: status(201) + `
      pm.test("Document recorded", () => { const d = pm.response.json(); pm.expect(d.type).to.eql("KIM"); pm.collectionVariables.set("documentId", d.id); });` }),
  request("The scheme's document history shows it", "GET", "/v1/schemes/{{schemeB}}/documents", { writes: true, query: { type: "KIM" }, tests: status(200) + `
      pm.test("KIM with its URL", () => { const i = pm.response.json().items.find(x => x.documentId === pm.collectionVariables.get("documentId")); pm.expect(i, "recorded KIM").to.exist; pm.expect(i.url).to.include("postman-"); pm.expect(i.linkOnly).to.eql(false); });` }),
  request("Recording the same link again does not duplicate it", "POST", "/v1/admin/documents", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", type: "KIM", url: "https://www.sebi.gov.in/sebi_data/attachdocs/postman-{{suffix}}.pdf", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html", schemeIds: ["{{schemeB}}"] }, tests: status(201) + `
      pm.test("Same document", () => pm.expect(pm.response.json().id).to.eql(pm.collectionVariables.get("documentId")));` }),
  request("Link must be a PDF", "POST", "/v1/admin/documents", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", type: "KIM", url: "https://www.sebi.gov.in/legal/page.html", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html", schemeIds: ["{{schemeB}}"] }, tests: status(400) }),
  request("Host must be on the official allowlist", "POST", "/v1/admin/documents", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", type: "KIM", url: "https://example.com/x.pdf", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html", schemeIds: ["{{schemeB}}"] }, tests: status(400) }),
  request("A SID covers exactly one scheme", "POST", "/v1/admin/documents", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", type: "SID", url: "https://www.sebi.gov.in/sebi_data/attachdocs/postman-sid-{{suffix}}.pdf", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html", schemeIds: ["{{schemeA}}", "{{schemeB}}"] }, tests: status(400) }),
  request("An addendum needs a base document and an effective date", "POST", "/v1/admin/documents", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", type: "ADDENDUM", url: "https://www.sebi.gov.in/sebi_data/attachdocs/postman-add-{{suffix}}.pdf", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html" }, tests: status(400) }),
  request("A draft must cite the SEBI filing page", "POST", "/v1/admin/documents", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", type: "SID", draft: true, url: "https://www.sebi.gov.in/sebi_data/attachdocs/postman-draft-{{suffix}}.pdf", evidenceUrl: "https://www.sebi.gov.in/legal/other-page.html", schemeIds: ["{{schemeB}}"] }, tests: status(400) }),
  request("Record a draft SID with the filing page as evidence", "POST", "/v1/admin/documents", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", type: "SID", draft: true, url: "https://www.sebi.gov.in/sebi_data/attachdocs/postman-draft-{{suffix}}.pdf", evidenceUrl: "https://www.sebi.gov.in/filings/mutual-funds/dec-2026/postman-{{suffix}}_1.html", schemeIds: ["{{schemeB}}"] }, tests: status(201) + `
      pm.test("Draft recorded", () => pm.expect(pm.response.json().draft).to.eql(true));` }),
  request("The draft is grouped separately in scheme details", "GET", "/v1/schemes/{{schemeB}}", { writes: true, tests: status(200) + `
      pm.test("Draft group present", () => pm.expect(pm.response.json().documents).to.have.property("draft"));` }),
  request("A factsheet period must be the first of the month", "POST", "/v1/admin/documents", { auth: "admin", writes: true, body: { amcId: "{{newAmcId}}", type: "FACTSHEET", url: "https://www.sebi.gov.in/sebi_data/attachdocs/postman-fs-{{suffix}}.pdf", evidenceUrl: "https://www.sebi.gov.in/legal/postman-evidence.html", period: "2026-10-15" }, tests: status(400) }),
]);

// ----- 7. admin writes: clients and keys --------------------------------------------------------------------------------
const clients = folder("7 Admin: clients, keys and rate limits (writes)",
  "Creates a read client, rotates and revokes its keys, and shows the per-client quota. Needs allowWrites=true.", [
  request("Create a read client", "POST", "/v1/admin/clients", { auth: "admin", writes: true, pre: suffix, body: { name: "postman-reader-{{suffix}}", scope: "read", rateLimit: 300 }, tests: status(201) + `
      const b = pm.response.json();
      pm.test("Client, key id and one-time token", () => { pm.expect(b.client.scope).to.eql("read"); pm.expect(b.keyId).to.be.a("string"); pm.expect(b.token).to.match(/^mfk_/); });
      pm.collectionVariables.set("clientId", b.client.id); pm.collectionVariables.set("keyId", b.keyId); pm.collectionVariables.set("readerToken", b.token);` }),
  request("Client names are unique", "POST", "/v1/admin/clients", { auth: "admin", writes: true, body: { name: "postman-reader-{{suffix}}", scope: "read" }, tests: status(409) }),
  request("Scope must be read or admin", "POST", "/v1/admin/clients", { auth: "admin", writes: true, body: { name: "postman-bad-{{suffix}}", scope: "root" }, tests: status(400) }),
  request("The new key reads the registry", "GET", "/v1/amcs", { auth: "reader", writes: true, tests: status(200) }),
  request("The new key is not an admin key", "GET", "/v1/admin/job-runs", { auth: "reader", writes: true, tests: status(403) }),
  request("List clients: keys without hashes", "GET", "/v1/admin/clients", { auth: "admin", writes: true, tests: status(200) + `
      const b = pm.response.json();
      pm.test("The new client and its key are listed", () => { const c = b.items.find(x => x.id === pm.collectionVariables.get("clientId")); pm.expect(c, "client").to.exist; pm.expect(c.keys.map(k => k.id)).to.include(pm.collectionVariables.get("keyId")); });
      pm.test("No key hash is exposed", () => pm.expect(JSON.stringify(b)).to.not.include('"hash"'));` }),
  request("Change the client's rate limit", "PATCH", "/v1/admin/clients/{{clientId}}", { auth: "admin", writes: true, body: { rateLimit: 500 }, tests: status(200) + `
      pm.test("New limit", () => pm.expect(pm.response.json().rateLimit).to.eql(500));` }),
  request("Change client: nothing to change", "PATCH", "/v1/admin/clients/{{clientId}}", { auth: "admin", writes: true, body: {}, tests: status(400) }),
  request("Change client: unknown id", "PATCH", "/v1/admin/clients/00000000-0000-0000-0000-000000000000", { auth: "admin", writes: true, body: { rateLimit: 10 }, tests: status(404) }),
  request("Rotate the key", "POST", "/v1/admin/keys/{{keyId}}/rotate", { auth: "admin", writes: true, tests: status(200) + `
      const b = pm.response.json();
      pm.test("Replacement key and the old key's expiry", () => { pm.expect(b.token).to.match(/^mfk_/); pm.expect(new Date(b.oldKeyExpiresAt) > new Date()).to.be.true; });
      pm.collectionVariables.set("replacementKeyId", b.keyId); pm.collectionVariables.set("replacementToken", b.token);` }),
  request("A key that is already rotating cannot rotate again", "POST", "/v1/admin/keys/{{keyId}}/rotate", { auth: "admin", writes: true, tests: status(404) }),
  request("The replacement key works", "GET", "/v1/amcs", { writes: true, headers: [{ key: "Authorization", value: "Bearer {{replacementToken}}" }], auth: "none", tests: status(200) }),
  request("The old key still works during the overlap", "GET", "/v1/amcs", { auth: "reader", writes: true, tests: status(200) }),
  request("Revoke the old key", "POST", "/v1/admin/keys/{{keyId}}/revoke", { auth: "admin", writes: true, tests: status(200) + `
      pm.test("Revoked", () => pm.expect(pm.response.json().revoked).to.eql(true));` }),
  request("The revoked key is refused at once", "GET", "/v1/amcs", { auth: "reader", writes: true, tests: status(401) }),
  request("Revoking it again", "POST", "/v1/admin/keys/{{keyId}}/revoke", { auth: "admin", writes: true, tests: status(404) }),
  request("Revoke the replacement key", "POST", "/v1/admin/keys/{{replacementKeyId}}/revoke", { auth: "admin", writes: true, tests: status(200) }),
  request("Quota: create a client allowed one request a minute", "POST", "/v1/admin/clients", { auth: "admin", writes: true, body: { name: "postman-quota-{{suffix}}", scope: "read", rateLimit: 1 }, tests: status(201) + `
      pm.collectionVariables.set("quotaToken", pm.response.json().token);` }),
  request("Quota: the second request in the minute is limited", "GET", "/v1/amcs", { auth: "none", writes: true, headers: [{ key: "Authorization", value: "Bearer {{quotaToken}}" }], pre: `
      // Spend the single allowed request first. (Rarely flaky if the minute boundary falls between the two calls.)
      pm.sendRequest({ url: pm.environment.get("baseUrl") + "/v1/amcs", method: "GET", header: { Authorization: "Bearer " + pm.collectionVariables.get("quotaToken") } }, () => {});`, tests: status(429) + isProblem + `
      pm.test("Retry-After tells when to come back", () => pm.expect(Number(pm.response.headers.get("Retry-After"))).to.be.within(1, 60));` }),
]);

// ----- assemble ---------------------------------------------------------------------------------------------------------
const collection = {
  info: {
    name: "MF Document Registry - full API (tested)",
    description: "Every route of the registry with tests on each request: service checks, authentication and validation, reads, job queue and review queue, and admin writes (catalogue, lifecycle, documents, clients and keys).\n\n" +
      "Setup: import this collection and the environment, set baseUrl, readToken and adminToken, and set deployment to development or production.\n" +
      "Read-only folders (0 to 3) are safe on any deployment. Folders 4 to 7 create sample records and keys; they run only when allowWrites is true, so use a disposable or test database.\n" +
      "Run in order. Run from the command line with: npx newman run docs/postman/mf-document-registry.postman_collection.json -e docs/postman/mf-document-registry.postman_environment.json\n" +
      "Generated by scripts/build-postman.mjs; edit that script and regenerate rather than editing this file.",
    schema: "https://schema.postman.com/json/collection/v2.1.0/collection.json",
  },
  auth: bearer("readToken"),
  event: [event("test", `
      pm.test("Never a server error", () => pm.expect(pm.response.code, "unexpected " + pm.response.code + " for " + pm.info.requestName).to.be.below(500));`)],
  variable: ["searchTerm", "schemeId", "amcId", "changeCursor", "jobRunId", "pollTries", "reviewReason", "suffix", "today", "newAmcId", "legacyAmcId", "legacySchemeId",
    "schemeA", "schemeB", "schemeC", "documentId", "clientId", "keyId", "readerToken", "replacementKeyId", "replacementToken", "quotaToken", "bigBody"].map(key => ({ key, value: "" })),
  item: [service, auth, reads, jobs, catalogue, lifecycle, docs, clients],
};

const environment = {
  id: "mf-document-registry-environment",
  name: "MF Document Registry - local",
  values: [
    ["baseUrl", "http://35.244.20.150", "default", "API address, no trailing slash. For a deployment use its public address."],
    ["readToken", "", "secret", "A read key (create one with POST /v1/admin/clients, or the demo token in development)."],
    ["adminToken", "", "secret", "An admin key from scripts/create-admin.ts."],
    ["userEmail", "demo.user@example.com", "default", "Email of a user created with scripts/create-user.ts (role user). Used by the login request."],
    ["userPassword", "Demo@User123", "default", "Password of that user."],
    ["adminEmail", "pv121416an@gmail.com", "default", "Email of an admin user created with scripts/create-user.ts (role admin)."],
    ["adminPassword", "Password@123", "default", "Password of that admin user."],
    ["deployment", "production", "default", "development or production: decides what the demo-token and documentation checks expect."],
    ["docsEnabled", "false", "default", "true when the server runs with ENABLE_DOCS=true."],
    ["searchTerm", "Axis", "default", "A name that exists in the registry; every seeded database contains Axis schemes."],
    ["knownAmfiCode", "", "default", "Optional: an AMFI scheme code present in the data (for example 100033 after an AMFI sync) to test the plan lookup."],
    ["allowWrites", "false", "default", "Set to true to run folders 4 to 7, which create sample AMCs, schemes, documents and keys."],
  ].map(([key, value, type, description]) => ({ key, value, type, enabled: true, description })),
  _postman_variable_scope: "environment",
};

writeFileSync(out + "/mf-document-registry.postman_collection.json", JSON.stringify(collection, null, 2) + "\n");
writeFileSync(out + "/mf-document-registry.postman_environment.json", JSON.stringify(environment, null, 2) + "\n");
const count = (items) => items.reduce((n, i) => n + (i.item ? count(i.item) : 1), 0);
console.log("folders:", collection.item.length, " requests:", count(collection.item));
