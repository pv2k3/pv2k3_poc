import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { app } from "../../src/app.ts";
import { db, locks, registryWrite } from "../../src/config/database.ts";
import { applyMaster, storeDocument } from "../../src/modules/ingestion/ingestion.service.ts";
import { issueKey } from "../../src/modules/auth/auth.service.ts";
import { parsePpfas } from "../../src/modules/ingestion/adapters/amc/factsheets.ts";
import { sources } from "../../src/modules/ingestion/ingestion.config.ts";

test("registry revisions, search alias, shared SAI, key rotation and job controls", async () => {
  const label = randomUUID();
  const record = { key: label, amc: "Registry test AMC " + label, code: String(Date.now()),
    name: "Example Nifty 50 Index Fund " + label, planName: "Direct Growth", category: "Index",
    isins: [], lastNavDate: new Date() };
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const root = "http://127.0.0.1:" + server.address().port;
  try {
    await applyMaster([record]);
    const renamed = { ...record, name: "Example Nifty 50 Passive Fund " + label };
    await applyMaster([renamed]);
    await applyMaster([renamed]);
    const fund = await db.amc.findUniqueOrThrow({ where: { sourceKey: label }, include: { schemes: { include: { plans: true, aliases: true } } } });
    assert.equal(fund.schemes.length, 1);
    const scheme = fund.schemes[0];
    assert.equal(scheme.plans.length, 1);
    assert.ok(scheme.aliases.some(row => row.name === record.name));
    const url = "https://www.sebi.gov.in/sebi_data/attachdocs/fixture.pdf";
    const page = { url: url + ".html", body: Buffer.from("recorded source") };
    const candidate = { naturalKey: label + ":sai", amcId: fund.id, type: "SAI", source: "SEBI", url };
    const factsheetPage = {
      url: sources.ppfas,
      body: readFileSync(new URL("../fixtures/ppfas-factsheets.html", import.meta.url)),
    };
    const [edition] = parsePpfas(factsheetPage.body.toString("utf8"), factsheetPage.url);
    await registryWrite(async tx => {
      await storeDocument(tx, { ...edition, naturalKey: label + ":factsheet", amcId: fund.id,
        type: "FACTSHEET", source: "AMC" }, factsheetPage);
      await storeDocument(tx, candidate, page, { url, body: Buffer.from("%PDF-first") });
      await storeDocument(tx, candidate, page, { url, body: Buffer.from("%PDF-second") });
      await storeDocument(tx, candidate, page, { url, body: Buffer.from("%PDF-second") });
      const other = await tx.scheme.create({ data: { amcId: fund.id, name: "Other scheme " + label, status: "ACTIVE" } });
      await storeDocument(tx, { ...candidate, type: "SID", naturalKey: label + ":unrelated-sid", schemeIds: [other.id] },
        page, { url, body: Buffer.from("%PDF-other") });
      await storeDocument(tx, { ...candidate, type: "SID", draft: true,
        naturalKey: label + ":draft", schemeIds: [other.id] }, page);
      await tx.documentVersion.updateMany({ where: { document: { naturalKey: label + ":draft" } },
        data: { health: "BROKEN" } });
    });
    const admin = await db.$transaction(async tx => {
      const client = await tx.apiClient.create({ data: { name: label, scope: "admin", rateLimit: 100 } });
      return issueKey(tx, client.id);
    });
    const call = (path, token, method = "GET", body) => fetch(root + path, {
      method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal((await call("/v1/amcs")).status, 401);
    assert.equal((await call("/v1/documents")).status, 401);
    const created = await call("/v1/admin/clients", admin.token, "POST", { name: label + "-reader", scope: "read", rateLimit: 30 });
    assert.equal(created.status, 201);
    const reader = await created.json();
    const amcs = await (await call("/v1/amcs", reader.token)).json();
    const published = amcs.items.find(item => item.id === fund.id).documents.FACTSHEET;
    assert.equal(published.length, 1);
    assert.equal(published[0].url, edition.url);
    const registryUrl = "/v1/documents?amc=" + fund.id;
    const catalog = await (await call(registryUrl, reader.token)).json();
    assert.equal(catalog.items.length, 5);
    assert.ok(catalog.items.every(item => item.amcId === fund.id && item.amcName === fund.name));
    const draftCatalog = await (await call(registryUrl + "&type=SID&draft=true", reader.token)).json();
    assert.equal(draftCatalog.items.length, 1);
    assert.equal(draftCatalog.items[0].draft, true);
    assert.equal(draftCatalog.items[0].url, null);
    const finalSids = await (await call(registryUrl + "&type=SID&draft=false", reader.token)).json();
    assert.equal(finalSids.items.length, 1);
    assert.equal(finalSids.items[0].url, url);
    const nextCatalogPage = await (await call(registryUrl + "&limit=2&page=2", reader.token)).json();
    assert.equal(nextCatalogPage.hasMore, true);
    assert.deepEqual(nextCatalogPage.items.map(item => item.id), catalog.items.slice(2, 4).map(item => item.id));
    const search = await call("/v1/schemes/search?q=" + encodeURIComponent(record.name), reader.token);
    assert.equal(search.status, 200);
    assert.equal((await search.json()).items[0].id, scheme.id);
    const detail = await (await call("/v1/schemes/" + scheme.id, reader.token)).json();
    assert.equal(detail.documents.SAI.length, 1);
    const history = await (await call("/v1/schemes/" + scheme.id + "/documents?type=SAI", reader.token)).json();
    assert.equal(history.items.length, 2);
    const firstPage = await (await call("/v1/schemes/" + scheme.id + "/documents?type=SAI&limit=1", reader.token)).json();
    const secondPage = await (await call("/v1/schemes/" + scheme.id + "/documents?type=SAI&limit=1&page=2", reader.token)).json();
    assert.equal(firstPage.hasMore, true);
    assert.equal(secondPage.hasMore, false);
    assert.deepEqual([...firstPage.items, ...secondPage.items].map(item => item.id), history.items.map(item => item.id));
    const filtered = await (await call("/v1/schemes/" + scheme.id + "/documents?type=SID", reader.token)).json();
    assert.deepEqual(filtered.items, []);
    assert.equal((await call("/v1/admin/jobs/lifecycle/run", reader.token, "POST")).status, 403);
    assert.ok([200, 202].includes((await call("/v1/admin/jobs/lifecycle/run", admin.token, "POST")).status));
    const feed = await (await call("/v1/changes?limit=1", reader.token)).json();
    assert.match(feed.nextCursor, /^\d+$/);
    const next = await (await call("/v1/changes?cursor=" + feed.nextCursor, reader.token)).json();
    assert.ok(next.items.every(item => BigInt(item.seq) > BigInt(feed.nextCursor)));
    const rotate = await call("/v1/admin/keys/" + reader.keyId + "/rotate", admin.token, "POST");
    assert.equal(rotate.status, 200);
    const replacement = await rotate.json();
    assert.equal((await call("/v1/admin/keys/" + reader.keyId + "/revoke", admin.token, "POST")).status, 200);
    assert.equal((await call("/v1/amcs", reader.token)).status, 401);
    assert.equal((await call("/v1/amcs", replacement.token)).status, 200);
  } finally {
    server.close();
    await db.$disconnect();
    await locks.end();
  }
});
