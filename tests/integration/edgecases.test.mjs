import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { app } from "../../src/app.ts";
import { db, locks, registryWrite } from "../../src/config/database.ts";
import { issueKey } from "../../src/modules/auth/auth.service.ts";
import { staleJobs } from "../../src/jobs/alerts.ts";
import { freshnessHours } from "../../src/jobs/freshness.ts";
import { applyMaster, resolveReviews, review, storeDocument, supersedeDrafts } from "../../src/modules/ingestion/ingestion.service.ts";
import { amcKey } from "../../src/modules/ingestion/adapters/amfi.adapter.ts";

const day = 86400000;
// A unique, checksum-valid ISIN per run, so reruns against a persistent database never collide.
function makeIsin() {
  const body = "INF" + randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
  const valid = text => {
    const digits = [...text].map(char => /\d/.test(char) ? char : String(char.charCodeAt(0) - 55)).join("");
    return [...digits].reverse().reduce((sum, digit, index) => {
      const number = Number(digit) * (index % 2 ? 2 : 1);
      return sum + (number > 9 ? number - 9 : number);
    }, 0) % 10 === 0;
  };
  return body + [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].find(check => valid(body + check));
}
const row = (label, code, over = {}) => ({ key: label, amc: "Edge AMC " + label, code: String(code),
  name: "Edge Fund " + label, planName: "Edge Fund " + label + " - Direct Growth", planType: "Direct", option: "Growth",
  category: "Equity Scheme - Edge", isins: [], lastNavDate: new Date(), ...over });

test("NAV date churn is written in bulk without change-feed noise, and activity follows the feed", async () => {
  const label = randomUUID();
  const base = Date.now() % 100000000 * 10;
  const quiet = row(label, base + 1, { lastNavDate: new Date(Date.now() - 60 * day) });
  const live = row(label + "-b", base + 2);
  await applyMaster([quiet, live]);
  const plan = await db.plan.findFirstOrThrow({ where: { identifiers: { some: { system: "AMFI_CODE", value: quiet.code } } } });
  const changes = () => db.changeLog.count({ where: { kind: "plan", entityId: plan.id } });
  assert.equal(await changes(), 1);
  const scheme = await db.scheme.findUniqueOrThrow({ where: { id: plan.schemeId } });
  assert.equal(scheme.status, "INACTIVE");

  // Only the date moves: no plan change event, but the stored date follows.
  const later = new Date(Date.now() - 59 * day);
  await applyMaster([{ ...quiet, lastNavDate: later }, live]);
  assert.equal(await changes(), 1);
  assert.equal((await db.plan.findUniqueOrThrow({ where: { id: plan.id } })).lastNavDate.toISOString().slice(0, 10), later.toISOString().slice(0, 10));

  // A quiet scheme that wakes up is promoted, and one that falls silent against the feed's newest date is demoted.
  await applyMaster([{ ...quiet, lastNavDate: new Date() }, live]);
  assert.equal((await db.scheme.findUniqueOrThrow({ where: { id: plan.schemeId } })).status, "ACTIVE");
  await applyMaster([{ ...quiet, lastNavDate: new Date(Date.now() - 45 * day) }, live]);
  assert.equal((await db.scheme.findUniqueOrThrow({ where: { id: plan.schemeId } })).status, "INACTIVE");
  const history = await db.statusHistory.findMany({ where: { schemeId: plan.schemeId }, orderBy: { recordedAt: "asc" } });
  assert.deepEqual(history.map(item => item.current), ["INACTIVE", "ACTIVE", "INACTIVE"]);
});

test("plans that leave the feed are deactivated and return when the code reappears", async () => {
  const label = randomUUID();
  const base = Date.now() % 100000000 * 10 + 5;
  const gone = row(label, base + 1);
  const stays = row(label + "-s", base + 2);
  await applyMaster([gone, stays]);
  const find = code => db.plan.findFirstOrThrow({ where: { identifiers: { some: { system: "AMFI_CODE", value: code } } } });
  assert.equal((await find(gone.code)).active, true);
  await applyMaster([stays]);
  assert.equal((await find(gone.code)).active, false);
  assert.equal((await find(stays.code)).active, true);
  await applyMaster([gone, stays]);
  assert.equal((await find(gone.code)).active, true);
});

test("reviews report whether they are new and close themselves when resolved", async () => {
  const label = randomUUID();
  await registryWrite(async tx => {
    assert.equal(await review(tx, "edge_case_probe", { label }), true);
    assert.equal(await review(tx, "edge_case_probe", { label }), false);
    assert.equal((await resolveReviews(tx, "edge_case_probe", { label })).count, 1);
    assert.equal(await review(tx, "edge_case_probe", { label }), false, "a resolved item is not re-raised or recounted");
  });
});

test("admins can add an AMC, a scheme and an alias, merge a rebrand, and clients can look plans up", async () => {
  const label = randomUUID();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const root = "http://127.0.0.1:" + server.address().port;
  const admin = await db.$transaction(async tx => {
    const client = await tx.apiClient.create({ data: { name: label, scope: "admin", rateLimit: 100000 } });
    return issueKey(tx, client.id);
  });
  const call = async (path, method = "GET", body) => {
    const response = await fetch(root + path, { method, headers: { authorization: "Bearer " + admin.token,
      ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  try {
    const evidenceUrl = "https://www.sebi.gov.in/legal/example.html";
    const created = await call("/v1/admin/amcs", "POST", { name: "Brand New " + label + " Mutual Fund" });
    assert.equal(created.status, 201);
    assert.equal((await call("/v1/admin/amcs", "POST", { name: "Brand New " + label + " Mutual Fund" })).status, 409);
    const scheme = await call("/v1/admin/schemes", "POST", { amcId: created.body.id, name: "Brand New Flexi Fund " + label,
      category: "Equity Scheme - Flexi Cap Fund", evidenceUrl });
    assert.equal(scheme.status, 201);
    assert.equal(scheme.body.status, "INACTIVE");
    assert.equal((await call("/v1/admin/schemes", "POST", { amcId: created.body.id, name: "brand new flexi fund " + label, evidenceUrl })).status, 409);
    const renamed = await call("/v1/admin/schemes/" + scheme.body.id, "PATCH", { name: "Brand New Flexi Cap Fund " + label, evidenceUrl });
    assert.equal(renamed.status, 200);
    assert.equal((await db.schemeAlias.count({ where: { schemeId: scheme.body.id, name: "Brand New Flexi Fund " + label } })), 1);

    // Rebrand: the old AMC identity is merged into the survivor, and a later AMFI sync follows the alias.
    const oldFund = await db.amc.create({ data: { name: "Legacy " + label, sourceKey: "legacy-" + label } });
    const old = await db.scheme.create({ data: { amcId: oldFund.id, name: "Legacy Fund " + label, status: "INACTIVE" } });
    const merged = await call("/v1/admin/amcs/" + oldFund.id + "/merge", "POST", { intoId: created.body.id });
    assert.equal(merged.status, 200);
    assert.equal(merged.body.movedSchemes, 1);
    assert.equal((await db.scheme.findUniqueOrThrow({ where: { id: old.id } })).amcId, created.body.id);
    assert.equal(await db.amc.count({ where: { id: oldFund.id } }), 0);
    const aliased = await call("/v1/admin/amcs/" + created.body.id + "/aliases", "POST", { name: "Rebranded " + label + " AMC" });
    assert.equal(aliased.status, 201);
    const isin = makeIsin();
    const code = String(Date.now() % 100000000 * 10 + 9);
    await applyMaster([{ ...row(label, code), key: amcKey("Rebranded " + label + " AMC"), amc: "Rebranded " + label + " AMC", name: "Brand New Flexi Cap Fund " + label,
      isins: [isin] }]);
    assert.equal(await db.amc.count({ where: { sourceKey: amcKey("Rebranded " + label + " AMC") } }), 0, "no duplicate AMC is created for an aliased name");
    const attached = await db.plan.findFirstOrThrow({ where: { identifiers: { some: { value: code } } } });
    assert.equal(attached.schemeId, scheme.body.id);

    const byIsin = await call("/v1/plans/lookup?isin=" + isin.toLowerCase());
    assert.equal(byIsin.status, 200);
    assert.equal(byIsin.body.scheme.id, scheme.body.id);
    assert.equal(byIsin.body.plan.planType, "Direct");
    assert.equal((await call("/v1/plans/lookup?amfiCode=" + code)).body.plan.id, attached.id);
    assert.equal((await call("/v1/plans/lookup")).status, 400);
    assert.equal((await call("/v1/plans/lookup?amfiCode=1&isin=" + isin)).status, 400);
    assert.equal((await call("/v1/plans/lookup?amfiCode=999999999999")).status, 404);
    assert.ok((await call("/v1/categories")).body.items.some(item => item.category === "Equity Scheme - Edge"));
    const status = await call("/v1/status");
    assert.equal(status.status, 200);
    assert.ok(Array.isArray(status.body.jobs));

    const clients = await call("/v1/admin/clients");
    assert.ok(clients.body.items.some(item => item.name === label && item.keys.length === 1));
    const self = clients.body.items.find(item => item.name === label);
    assert.equal((await call("/v1/admin/clients/" + self.id, "PATCH", { scope: "read" })).status, 409);
    assert.equal((await call("/v1/admin/clients/" + self.id, "PATCH", { rateLimit: 5000 })).body.rateLimit, 5000);

    for (let index = 0; index < 3; index++) {
      await registryWrite(tx => review(tx, "edge_page_probe", { label, index }));
    }
    const first = await call("/v1/admin/reviews?reason=edge_page_probe&limit=2");
    assert.equal(first.body.items.length, 2);
    assert.equal(first.body.hasMore, true);
    const second = await call("/v1/admin/reviews?reason=edge_page_probe&limit=2&page=2");
    assert.equal(second.body.items.length, 1);
    assert.equal(second.body.hasMore, false);
    assert.equal((await call("/v1/admin/job-runs?limit=1&page=1")).status, 200);
  } finally {
    server.close();
  }
});

test("a new scheme with no NAV yet but a recent launch is an open NFO, and promotes on its first price", async () => {
  const label = randomUUID();
  const code = String(Date.now() % 100000000 * 10 + 3);
  const fresh = row(label, code, { lastNavDate: null, launchDate: new Date(Date.now() - 5 * day) });
  const other = row(label + "-x", Number(code) + 1);
  await applyMaster([fresh, other]);
  const plan = await db.plan.findFirstOrThrow({ where: { identifiers: { some: { value: code } } }, include: { scheme: true } });
  assert.equal(plan.scheme.status, "NFO_OPEN");
  await applyMaster([{ ...fresh, lastNavDate: new Date() }, other]);
  assert.equal((await db.scheme.findUniqueOrThrow({ where: { id: plan.schemeId } })).status, "ACTIVE");
});

test("a re-filed draft supersedes the earlier one and stays in history", async () => {
  const label = randomUUID();
  const fund = await db.amc.create({ data: { name: label, sourceKey: label } });
  const scheme = await db.scheme.create({ data: { amcId: fund.id, name: "Draft " + label, status: "DRAFT_FILED" } });
  const page = { url: "https://www.sebi.gov.in/filings/mutual-funds/" + label + ".html", body: Buffer.from("listing") };
  const store = (name, date) => registryWrite(async tx => {
    const naturalKey = JSON.stringify(["SEBI", "DRAFT", page.url + name]);
    await storeDocument(tx, { naturalKey, amcId: fund.id, type: "SID", draft: true, source: "SEBI", schemeIds: [scheme.id],
      url: "https://www.sebi.gov.in/sebi_data/attachdocs/" + label + name + ".pdf", date }, page);
    await supersedeDrafts(tx, scheme.id, naturalKey, date);
  });
  await store("-old", new Date("2026-06-01"));
  await store("-new", new Date("2026-09-01"));
  const docs = await db.document.findMany({ where: { amcId: fund.id }, orderBy: { naturalKey: "asc" } });
  assert.deepEqual(docs.map(item => item.variant), [null, "superseded"]); // "-new" sorts before "-old"
  await store("-old", new Date("2026-06-01"));
  assert.equal((await db.document.findFirstOrThrow({ where: { amcId: fund.id, naturalKey: { contains: "-new" } } })).variant, null);
});

test("lifecycle: earlier mergers follow a later merger, and NFO dates on creation carry evidence", async () => {
  const label = randomUUID();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const root = "http://127.0.0.1:" + server.address().port;
  const admin = await db.$transaction(async tx => {
    const client = await tx.apiClient.create({ data: { name: label, scope: "admin", rateLimit: 100000 } });
    return issueKey(tx, client.id);
  });
  const call = async (path, method, body) => {
    const response = await fetch(root + path, { method, headers: { authorization: "Bearer " + admin.token, "content-type": "application/json" },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const evidenceUrl = "https://www.sebi.gov.in/legal/example.html";
  try {
    const fund = await db.amc.create({ data: { name: label, sourceKey: label } });
    const make = (name, extra = {}) => db.scheme.create({ data: { amcId: fund.id, name: name + label, status: "ACTIVE", ...extra } });
    const [a, b, c] = [await make("A "), await make("B "), await make("C ")];
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    await call("/v1/admin/schemes/" + a.id + "/lifecycle", "POST", { evidence: "confirmed_merger", effective: today, evidenceUrl, successorId: b.id });
    await call("/v1/admin/schemes/" + b.id + "/lifecycle", "POST", { evidence: "confirmed_merger", effective: today, evidenceUrl, successorId: c.id });
    assert.equal((await db.scheme.findUniqueOrThrow({ where: { id: a.id } })).successorId, c.id);

    const created = await call("/v1/admin/schemes", "POST", { amcId: fund.id, name: "NFO " + label, evidenceUrl,
      status: "DRAFT_FILED", nfoOpen: today, nfoClose: today });
    assert.equal(created.status, 201);
    assert.equal(await db.attributeHistory.count({ where: { schemeId: created.body.id, field: { in: ["nfoOpen", "nfoClose"] } } }), 2);
    await jobsLifecycle();
    assert.equal((await db.scheme.findUniqueOrThrow({ where: { id: created.body.id } })).status, "NFO_OPEN");

    const draft = await call("/v1/admin/documents", "POST", { amcId: fund.id, type: "SID", draft: true, schemeIds: [created.body.id],
      url: "https://www.sebi.gov.in/sebi_data/attachdocs/x.pdf", evidenceUrl: "https://www.sebi.gov.in/other/page.html" });
    assert.equal(draft.status, 400);
  } finally { server.close(); }
});

async function jobsLifecycle() {
  const { jobs } = await import("../../src/jobs/worker.ts");
  await jobs.lifecycle();
}

test("keys issued under the previous secret keep working during a secret rotation", async () => {
  const label = randomUUID();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const root = "http://127.0.0.1:" + server.address().port;
  const original = process.env.API_KEY_SECRET;
  const oldSecret = "previous-secret-for-rotation-test-0123456789";
  try {
    process.env.API_KEY_SECRET = oldSecret;
    const issued = await db.$transaction(async tx => {
      const client = await tx.apiClient.create({ data: { name: label, scope: "read", rateLimit: 100000 } });
      return issueKey(tx, client.id);
    });
    process.env.API_KEY_SECRET = original;
    const attempt = () => fetch(root + "/v1/amcs", { headers: { authorization: "Bearer " + issued.token } });
    assert.equal((await attempt()).status, 401);
    process.env.API_KEY_SECRET_PREVIOUS = oldSecret;
    assert.equal((await attempt()).status, 200);
  } finally {
    process.env.API_KEY_SECRET = original;
    delete process.env.API_KEY_SECRET_PREVIOUS;
    server.close();
  }
});

test("segregated portfolios attach to their parent scheme, or raise one review per scheme (not per plan)", async () => {
  const label = randomUUID();
  const base = Date.now() % 100000000 * 10 + 20;
  const parent = row(label, base + 1, { name: "Parent Fund " + label });
  const child = (code, option) => row(label, code, { name: "Parent Fund " + label + " (No. of segregated portfolios- 1)",
    planName: "Parent Fund " + label + "- Segregated Portfolio 1 - " + option, planType: "", option });
  await applyMaster([parent, child(base + 2, "IDCW"), child(base + 3, "Direct IDCW")]);
  const parentScheme = (await db.plan.findFirstOrThrow({ where: { identifiers: { some: { value: String(base + 1) } } } })).schemeId;
  const segScheme = await db.plan.findFirstOrThrow({ where: { identifiers: { some: { value: String(base + 2) } } }, include: { scheme: true } });
  assert.equal(segScheme.scheme.parentId, parentScheme);
  assert.equal(await db.plan.count({ where: { schemeId: segScheme.schemeId } }), 2);

  const orphanLabel = randomUUID();
  const orphanBase = base + 10;
  const orphan = code => row(orphanLabel, code, { name: "Missing Fund " + orphanLabel + " (No. of segregated portfolios- 1)",
    planName: "Missing Fund " + orphanLabel + "- Segregated Portfolio 1 - IDCW" });
  const result = await applyMaster([row(orphanLabel + "-other", orphanBase), orphan(orphanBase + 1), orphan(orphanBase + 2)]);
  assert.equal(result.failed, 1, "two plans of one orphan scheme raise a single review");
  assert.equal(await db.plan.count({ where: { identifiers: { some: { value: String(orphanBase + 1) } } } }), 0);
});

test("stale-source detection flags only jobs past their window", async () => {
  const hour = 3600000;
  const names = ["sebi-drafts", "ppfas-factsheets", "360-factsheets"];
  await db.jobRun.deleteMany({ where: { name: { in: names } } });
  const run = (name, hoursAgo, status) => db.jobRun.create({ data: { name, status, found: 5, createdAt: new Date(Date.now() - hoursAgo * hour),
    finishedAt: new Date(Date.now() - (hoursAgo - 0.1) * hour) } });
  await run("sebi-drafts", 60, "SUCCEEDED");        // last success 60 h ago, window 24 h -> stale
  await run("ppfas-factsheets", 60, "SUCCEEDED");   // old first run...
  await run("ppfas-factsheets", 2, "SUCCEEDED");    // ...but a recent success -> fresh
  await run("360-factsheets", 1, "FAILED");         // too young to judge -> not stale
  const stale = await staleJobs(db, names, freshnessHours);
  assert.deepEqual(stale.map(item => item.job), ["sebi-drafts"]);
  assert.equal(stale[0].freshnessHours, 24);
});

test("duplicate AMCs (seed key vs AMFI legal name) are folded together with their schemes and documents", async () => {
  const brand = "zq" + randomUUID().replace(/-/g, "").slice(0, 8);
  const short = await db.amc.create({ data: { name: brand + " Mutual Fund", sourceKey: brand } });
  const long = await db.amc.create({ data: { name: brand + " Investment Management Pvt Ltd", sourceKey: brand + " investment management pvt ltd" } });
  const kept = await db.scheme.create({ data: { amcId: short.id, name: "Kept " + brand, status: "INACTIVE" } });
  const moved = await db.scheme.create({ data: { amcId: long.id, name: "Moved " + brand, status: "ACTIVE" } });
  const doc = await db.document.create({ data: { amcId: short.id, type: "SAI", naturalKey: "dupe-" + brand } });
  await applyMaster([row(brand, Date.now() % 100000000 * 10 + 4, { key: amcKey(brand + " Investment Management Pvt Ltd"), amc: brand + " Investment Management Pvt Ltd" })]);
  assert.equal(await db.amc.count({ where: { id: long.id } }), 0, "the duplicate AMC is gone");
  assert.equal((await db.scheme.findUniqueOrThrow({ where: { id: moved.id } })).amcId, short.id);
  assert.equal((await db.scheme.findUniqueOrThrow({ where: { id: kept.id } })).amcId, short.id);
  assert.equal((await db.document.findUniqueOrThrow({ where: { id: doc.id } })).amcId, short.id);
  assert.ok(await db.amcAlias.findFirst({ where: { amcId: short.id, name: brand + " investment management pvt ltd" } }), "old key kept as alias");
});

test("a renamed '(erstwhile ...)' scheme matches its seed record instead of duplicating it, and an existing duplicate heals", async () => {
  const label = randomUUID().replace(/-/g, "").slice(0, 8);
  const fund = await db.amc.create({ data: { name: "Erst " + label, sourceKey: "erst" + label } });
  const seed = await db.scheme.create({ data: { amcId: fund.id, name: "Zed Large Cap Fund " + label, status: "INACTIVE" } });
  const sai = await db.document.create({ data: { amcId: fund.id, type: "KIM", naturalKey: "erst-doc-" + label } });
  await db.documentScheme.create({ data: { documentId: sai.id, schemeId: seed.id, evidence: "https://www.sebi.gov.in/x" } });
  const code = Date.now() % 100000000 * 10 + 6;
  const feed = [row("erst" + label, code, { amc: "Erst " + label, key: "erst" + label, name: "Zed Large Cap Fund " + label + " (erstwhile Bluechip Fund)" })];
  const first = await applyMaster(feed);
  assert.equal(first.failed, 0);
  assert.equal(await db.scheme.count({ where: { amcId: fund.id } }), 1, "no second scheme was created");
  const merged = await db.scheme.findUniqueOrThrow({ where: { id: seed.id }, include: { aliases: true, plans: true } });
  assert.equal(merged.name, "Zed Large Cap Fund " + label + " (erstwhile Bluechip Fund)");
  assert.ok(merged.aliases.some(alias => alias.name === "Zed Large Cap Fund " + label), "the earlier name is an alias");
  assert.equal(merged.plans.length, 1);

  // An environment that already holds the duplicate (placeholder created after the AMFI scheme) repairs itself.
  const placeholder = await db.scheme.create({ data: { amcId: fund.id, name: "Zed Large Cap Fund " + label, status: "DRAFT_FILED" } });
  const draft = await db.document.create({ data: { amcId: fund.id, type: "SID", draft: true, naturalKey: "erst-draft-" + label } });
  await db.documentScheme.create({ data: { documentId: draft.id, schemeId: placeholder.id, evidence: "https://www.sebi.gov.in/y" } });
  const second = await applyMaster(feed);
  assert.equal(second.failed, 0, "no identity conflict is raised");
  assert.equal(await db.scheme.count({ where: { amcId: fund.id } }), 1);
  assert.equal(await db.scheme.count({ where: { id: placeholder.id } }), 0);
  assert.ok(await db.documentScheme.findFirst({ where: { documentId: draft.id, schemeId: seed.id } }), "its document link moved to the survivor");
});

test("a NUL byte anywhere in a request is a 400, not a 500", async () => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const root = "http://127.0.0.1:" + server.address().port;
  const label = randomUUID();
  const admin = await db.$transaction(async tx => {
    const client = await tx.apiClient.create({ data: { name: label, scope: "admin", rateLimit: 100000 } });
    return issueKey(tx, client.id);
  });
  const nul = String.fromCharCode(0);
  const headers = { authorization: "Bearer " + admin.token, "content-type": "application/json" };
  try {
    assert.equal((await fetch(root + "/v1/schemes/search?q=" + encodeURIComponent("ab" + nul + "cd"), { headers })).status, 400);
    assert.equal((await fetch(root + "/v1/admin/amcs", { method: "POST", headers, body: JSON.stringify({ name: "Bad" + nul + " Fund" }) })).status, 400);
    assert.equal((await fetch(root + "/v1/admin/schemes", { method: "POST", headers, body: JSON.stringify({ amcId: randomUUID(), name: "x" + nul + "y", evidenceUrl: "https://www.sebi.gov.in/a" }) })).status, 400);
    assert.equal((await fetch(root + "/v1/schemes/search?q=normal", { headers })).status, 200);
  } finally { server.close(); }
});

test("AMFI reviews close themselves once the feed stops raising them", async () => {
  const label = randomUUID();
  const base = Date.now() % 100000000 * 10 + 40;
  const orphanName = "Closing Fund " + label + " (No. of segregated portfolios- 1)";
  const orphan = row(label, base + 1, { name: orphanName, planName: "Closing Fund " + label + "- Segregated Portfolio 1 - IDCW" });
  assert.equal((await applyMaster([orphan])).failed, 1);
  const open = () => db.reviewItem.count({ where: { reason: "segregated_parent_required", resolvedAt: null, payload: { path: ["name"], equals: orphanName } } });
  assert.equal(await open(), 1);
  assert.equal((await applyMaster([orphan])).failed, 0, "a known open review is not counted again");
  assert.equal(await open(), 1);
  // The parent appears in the feed: the child links to it and the review is closed.
  await applyMaster([row(label, base + 2, { name: "Closing Fund " + label }), orphan]);
  assert.equal(await open(), 0);
});

test.after(async () => {
  await db.$disconnect();
  await locks.end();
});
