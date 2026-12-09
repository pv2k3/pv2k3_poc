import { fork } from "node:child_process";
import { once } from "node:events";
import { Agent, request } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { db } from "../src/config/database.ts";
import { issueKey } from "../src/modules/auth/auth.service.ts";

const scenarios = {
  light: { seconds: 100, requestsPerUser: 1 },
  browse: { seconds: 100, requestsPerUser: 2 },
  peak: { seconds: 40, requestsPerUser: 2 },
  burst: { seconds: 0, requestsPerUser: 1 },
};
const scenario = process.argv[2];
if (!Object.hasOwn(scenarios, scenario)) throw new Error("Choose light, browse, peak, or burst");
const { seconds, requestsPerUser } = scenarios[scenario];
if (!new URL(process.env.DATABASE_URL || "postgresql://localhost/").pathname.endsWith("_benchmark")) {
  throw new Error("Use a dedicated database ending in _benchmark");
}

const users = 10000;
const sockets = 256;
const timeoutMs = 10000;
const total = users * requestsPerUser;
const agent = new Agent({ keepAlive: true, maxSockets: sockets });
const amc = await db.amc.findUniqueOrThrow({ where: { sourceKey: "benchmark-fixture" } });
const schemes = await db.scheme.findMany({ where: { amcId: amc.id }, orderBy: { name: "asc" }, select: { id: true, name: true } });
const corpus = {
  schemes: schemes.length,
  plans: await db.plan.count({ where: { scheme: { amcId: amc.id } } }),
  versions: await db.documentVersion.count({ where: { document: { amcId: amc.id } } }),
};
if (corpus.schemes < 2000 || corpus.versions < 100000) throw new Error("Seed the benchmark database with scripts/benchmark.ts first");
const { token, keyId } = await db.$transaction(async tx => {
  const client = await tx.apiClient.upsert({ where: { name: "load-10000" }, update: {}, create: {
    name: "load-10000", scope: "read", rateLimit: 100000,
  } });
  return issueKey(tx, client.id);
});

function workload(index: number) {
  // Interleave independent users. Every paced user gets one request in each half.
  const user = index % users;
  const turn = Math.floor(index / users);
  const scheme = schemes[(user * 31 + turn * 17) % schemes.length];
  const mix = (user * 37 + turn * 13) % 100;
  if (mix < 35) {
    const query = user % 2 ? scheme.name.replace("Fund", "Fnd") : scheme.name;
    return { route: "search", path: "/v1/schemes/search?q=" + encodeURIComponent(query) };
  }
  if (mix < 80) return { route: "scheme", path: "/v1/schemes/" + scheme.id };
  if (mix < 95) return { route: "history", path: "/v1/schemes/" + scheme.id + "/documents?limit=20" };
  return { route: "amcs", path: "/v1/amcs" };
}

type Sample = { route: string; status: string; elapsed: number; serviceElapsed: number };
let port: number;
function send(index: number, scheduled: number): Promise<Sample> {
  const { route, path } = workload(index);
  const dispatched = performance.now();
  return new Promise(resolve => {
    const finish = (status: string) => {
      const now = performance.now();
      resolve({ route, status, elapsed: now - scheduled, serviceElapsed: now - dispatched });
    };
    const signal = AbortSignal.timeout(timeoutMs);
    const req = request({ port, host: "127.0.0.1", path, agent, signal,
      headers: { authorization: "Bearer " + token } }, res => {
      res.on("error", () => finish(signal.aborted ? "timeout" : "transport"));
      res.on("end", () => finish(String(res.statusCode)));
      res.resume();
    });
    req.on("error", () => finish(signal.aborted ? "timeout" : "transport"));
    req.end();
  });
}

function percentile(values: number[], p: number) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return Math.round(values[Math.ceil(values.length * p) - 1] * 10) / 10;
}

function summary(rows: Sample[]) {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.status] = (counts[row.status] || 0) + 1;
  const success = rows.filter(row => row.status === "200");
  return {
    requests: rows.length, status: counts,
    successP50Ms: percentile(success.map(row => row.elapsed), 0.50),
    successP95Ms: percentile(success.map(row => row.elapsed), 0.95),
    successP99Ms: percentile(success.map(row => row.elapsed), 0.99),
    dispatchedSuccessP95Ms: percentile(success.map(row => row.serviceElapsed), 0.95),
    allOutcomesP95Ms: percentile(rows.map(row => row.elapsed), 0.95),
  };
}

// The service uses a separate Node process so load generation doesn't occupy its event loop.
const child = fork(new URL("./load-api.ts", import.meta.url), { stdio: ["ignore", "inherit", "pipe", "ipc"] });
let apiStderrBytes = 0;
child.stderr?.on("data", chunk => {
  if (!apiStderrBytes) console.error(chunk.toString().slice(0, 600));
  apiStderrBytes += chunk.length;
});
try {
  const ready = await Promise.race([once(child, "message").then(([message]) => message),
    once(child, "exit").then(([code]) => { throw new Error("API exited during startup: " + code); })]);
  port = Number(ready);
  const warm = await Promise.all(Array.from({ length: 32 }, (_, index) => send(index, performance.now())));
  if (warm.some(row => row.status !== "200")) throw new Error("Warmup did not return all HTTP 200 responses");

  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const start = performance.now();
  let inFlight = 0;
  let maximumInFlight = 0;
  const responses = [];
  const interval = seconds * 1000 / total;
  for (let index = 0; index < total; index++) {
    const schedule = start + index * interval;
    if (interval > 0 && schedule > performance.now()) await wait(Math.max(1, schedule - performance.now()));
    inFlight++;
    maximumInFlight = Math.max(maximumInFlight, inFlight);
    responses.push(send(index, schedule).finally(() => inFlight--));
  }
  const samples = await Promise.all(responses);
  const elapsed = (performance.now() - start) / 1000;
  loop.disable();
  const stats = once(child, "message").then(([message]) => message);
  child.send("stats");
  const api = await Promise.race([stats, wait(2000, null, { ref: false })]);
  console.log(JSON.stringify({
    scenario, users, requestsPerUser, targetArrivalSeconds: seconds, targetRps: seconds ? total / seconds : null,
    sockets, timeoutMs, corpus, apiStderrBytes, elapsedSeconds: +elapsed.toFixed(2), maximumInFlight,
    successRps: +(samples.filter(row => row.status === "200").length / elapsed).toFixed(2),
    clientEventLoopP95Ms: +(loop.percentile(95) / 1e6).toFixed(1), api,
    total: summary(samples), routes: Object.fromEntries(
      ["search", "scheme", "history", "amcs"].map(route => [route, summary(samples.filter(row => row.route === route))])),
  }));
} finally {
  agent.destroy();
  child.kill("SIGTERM");
  await db.apiKey.update({ where: { id: keyId }, data: { revokedAt: new Date() } });
  await db.$disconnect();
}
