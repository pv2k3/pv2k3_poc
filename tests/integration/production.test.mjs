import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { db, locks, registryWrite } from "../../src/config/database.ts";
import { issueKey } from "../../src/modules/auth/auth.service.ts";
import { jobs, processOne } from "../../src/jobs/worker.ts";
import { dueLinkIds, storeDocument } from "../../src/modules/ingestion/ingestion.service.ts";

async function newApi() {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { app } from "./src/app.ts";
    const server = app.listen(0, "127.0.0.1", () => process.send(server.address().port));
  `], { env: process.env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  try {
    const port = await Promise.race([once(child, "message").then(([message]) => message),
      once(child, "exit").then(([code]) => { throw new Error("API subprocess exited " + code); })]);
    return { url: "http://127.0.0.1:" + port, stop: () => { child.kill(); } };
  } catch (error) {
    child.kill();
    throw error;
  }
}

test("API replicas share the same rate limit and observe cross-replica revocation", async () => {
  const name = randomUUID();
  const credentials = await db.$transaction(async tx => {
    const client = await tx.apiClient.create({ data: { name, scope: "read", rateLimit: 2 } });
    return issueKey(tx, client.id);
  });
  const a = await newApi();
  const b = await newApi();
  const headers = { authorization: "Bearer " + credentials.token };
  try {
    const [{ remainder }] = await db.$queryRaw`SELECT (60-extract(second FROM clock_timestamp()))::float AS remainder`;
    if (remainder < 5) await wait(remainder * 1000 + 300);
    const send = api => fetch(api.url + "/v1/amcs", { headers });
    const results = await Promise.all([send(a), send(b), send(a), send(b)]);
    assert.deepEqual(results.map(row => row.status).sort(), [200, 200, 429, 429]);
    for (const row of results.filter(row => row.status === 429)) assert.ok(Number(row.headers.get("retry-after")) >= 1);
    await db.apiKey.update({ where: { id: credentials.keyId }, data: { revokedAt: new Date() } });
    assert.equal((await send(b)).status, 401);
    const highRate = await db.$transaction(async tx => {
      const client = await tx.apiClient.create({ data: { name: name + "-batched", scope: "read", rateLimit: 105 } });
      return issueKey(tx, client.id);
    });
    const [clock] = await db.$queryRaw`SELECT (60-extract(second FROM clock_timestamp()))::float AS remainder`;
    if (clock.remainder < 8) await wait(clock.remainder * 1000 + 300);
    const highHeaders = { authorization: "Bearer " + highRate.token };
    const burst = await Promise.all(Array.from({ length: 110 }, (_, index) =>
      fetch((index % 2 ? a : b).url + "/v1/amcs", { headers: highHeaders })));
    assert.ok(burst.every(row => [200, 429].includes(row.status)));
    const success = burst.filter(row => row.status === 200);
    assert.ok(success.length >= 103 && success.length <= 105);
    await Promise.all(burst.map(row => row.arrayBuffer()));
  } finally { a.stop(); b.stop(); }
});

test("workers reclaim abandoned jobs and only one session claims each attempt", async () => {
  const stale = new Date(Date.now() - 5 * 60000);
  const run = await db.jobRun.create({ data: { name: "lifecycle", status: "RUNNING", attempts: 1, startedAt: stale,
    heartbeatAt: stale, dueAt: new Date("2001-01-01") } });
  await Promise.all([processOne(), processOne()]);
  const finished = await db.jobRun.findUniqueOrThrow({ where: { id: run.id } });
  assert.equal(finished.attempts, 2);
  assert.equal(finished.status, "SUCCEEDED");
  assert.ok(finished.finishedAt && finished.heartbeatAt > stale);
  const exhausted = await db.jobRun.create({ data: { name: "lifecycle", status: "RUNNING", attempts: 3, startedAt: stale,
    heartbeatAt: stale, dueAt: new Date("2002-01-01") } });
  await processOne();
  assert.equal((await db.jobRun.findUniqueOrThrow({ where: { id: exhausted.id } })).status, "FAILED");
});

test("link checks select one revision per URL, including a re-observed earlier hash", async () => {
  const name = randomUUID();
  const url = "https://www.sebi.gov.in/sebi_data/attachdocs/" + name + ".pdf";
  const page = { url: url + ".html", body: Buffer.from("recorded source") };
  const fund = await db.amc.create({ data: { name, sourceKey: name } });
  const fields = { naturalKey: name, amcId: fund.id, type: "FACTSHEET", source: "SEBI", url, period: new Date() };
  await registryWrite(async tx => {
    for (const content of ["A", "B", "A"]) {
      await storeDocument(tx, fields, page, { url, body: Buffer.from("%PDF-" + content), headers: { etag: content } });
    }
    await tx.documentVersion.updateMany({ where: { url }, data: {
      lastCheckedAt: new Date("2000-01-01"), lastVerifiedAt: new Date("2000-01-01"),
    } });
  });
  const versions = await db.documentVersion.findMany({ where: { url }, orderBy: { lastObservedAt: "desc" } });
  assert.equal(versions.length, 2);
  assert.equal(versions[0].etag, "A");
  const eligible = await dueLinkIds(false, 500);
  assert.ok(eligible.includes(versions[0].id));
  assert.ok(!eligible.includes(versions[1].id));
});

test("a completed health batch atomically queues one continuation", async () => {
  const name = "fixture-link-batch";
  jobs[name] = async () => ({ found: 25, failed: 1, continuation: true });
  try {
    const run = await db.jobRun.create({ data: { name, dueAt: new Date("2003-01-01") } });
    await Promise.all([processOne(), processOne()]);
    const finished = await db.jobRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(finished.status, "PARTIAL");
    const next = await db.jobRun.findMany({ where: { dedupeKey: "continue:" + run.id } });
    assert.equal(next.length, 1);
    assert.equal(next[0].name, name);
    assert.ok(next[0].dueAt > finished.finishedAt);
  } finally { delete jobs[name]; }
});

test.after(async () => {
  await db.$disconnect();
  await locks.end();
});
