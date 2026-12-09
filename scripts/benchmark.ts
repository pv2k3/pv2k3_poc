import { app } from "../src/app.ts";
import { db } from "../src/config/database.ts";
import { redis } from "../src/config/redis.ts";
import { issueKey } from "../src/modules/auth/auth.service.ts";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";

// Uses a separate, migrated database. Synthetic records remain available for inspection.
if (!new URL(process.env.DATABASE_URL || "postgresql://localhost/").pathname.endsWith("_benchmark")) {
  throw new Error("DATABASE_URL must name a dedicated database ending in _benchmark");
}
const marker = "benchmark-fixture";
const amc = await db.amc.upsert({ where: { sourceKey: marker }, update: {}, create: { name: "Benchmark AMC", sourceKey: marker } });
const schemeCount = await db.scheme.count({ where: { amcId: amc.id } });
if (!schemeCount) {
  await db.$executeRaw`INSERT INTO "Scheme" (id,"amcId",name,status,"updatedAt") SELECT gen_random_uuid(), ${amc.id}::uuid,
    'Benchmark ' || CASE WHEN n%3=0 THEN 'Nifty Index Fund ' WHEN n%3=1 THEN 'Bluechip Growth Fund ' ELSE 'Liquid Fund ' END || n,
    'ACTIVE', now() FROM generate_series(1,2000) n`;
  await db.$executeRaw`INSERT INTO "Plan" (id,"schemeId",name) SELECT gen_random_uuid(), s.id, 'Plan ' || n
    FROM "Scheme" s CROSS JOIN LATERAL generate_series(1, CASE WHEN s.name LIKE '% Fund %0' THEN 3 ELSE 8 END) n WHERE s."amcId"=${amc.id}::uuid`;
  const page = await db.sourcePage.create({ data: { url: "https://www.sebi.gov.in/benchmark", hash: marker, body: Buffer.from(marker) } });
  await db.$executeRaw`INSERT INTO "Document" (id,"amcId","naturalKey",type) SELECT gen_random_uuid(), ${amc.id}::uuid, 'benchmark:' || s.id, 'SID'
    FROM "Scheme" s WHERE s."amcId"=${amc.id}::uuid`;
  await db.$executeRaw`INSERT INTO "DocumentScheme" ("documentId","schemeId",evidence)
    SELECT d.id,s.id,'https://www.sebi.gov.in/benchmark' FROM "Document" d JOIN "Scheme" s ON d."naturalKey"='benchmark:' || s.id`;
  await db.$executeRaw`INSERT INTO "DocumentVersion" (id,"documentId",source,url,"revisionKey","sourcePageId")
    SELECT gen_random_uuid(), d.id,'SEBI','https://www.sebi.gov.in/benchmark.pdf',n::text,${page.id}::uuid
    FROM "Document" d CROSS JOIN generate_series(1,50) n WHERE d."amcId"=${amc.id}::uuid`;
}
const { token } = await db.$transaction(async tx => {
  const client = await tx.apiClient.upsert({ where: { name: marker }, update: {}, create: { name: marker, scope: "read", rateLimit: 100000 } });
  return issueKey(tx, client.id);
});
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const headers = { authorization: "Bearer " + token };
const root = "http://127.0.0.1:" + server.address().port + "/v1/schemes/search?q=";
const terms = ["Nifty Indx", "Bluechip Growth", "Liquid Fund", "Benchmrk 150"];
try {
  await Promise.all(terms.map(async term => {
    const response = await fetch(root + encodeURIComponent(term), { headers });
    if (!response.ok) throw new Error("Search warm-up returned " + response.status);
    await response.arrayBuffer();
  }));
  const start = performance.now();
  const requests = [];
  const latencies = [];
  let errors = 0;
  for (let i = 0; i < 2000; i++) {
    const delay = start + i * 5 - performance.now();
    if (delay > 0) await wait(delay);
    requests.push((async () => {
      const sent = performance.now();
      try {
        const result = await fetch(root + encodeURIComponent(terms[i % terms.length]), { headers, signal: AbortSignal.timeout(10000) });
        await result.arrayBuffer();
        if (result.ok) latencies.push(performance.now() - sent);
        else errors++;
      } catch { errors++; }
    })());
  }
  await Promise.all(requests);
  latencies.sort((a,b) => a-b);
  console.log(JSON.stringify({ offeredRps: 200, requests: requests.length, errors,
    achievedRps: requests.length / ((performance.now() - start) / 1000),
    p95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1] }));
  if (errors) process.exitCode = 1;
} finally {
  server.close();
  redis?.disconnect();
  await db.$disconnect();
}
