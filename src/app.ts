import express from "express";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { getAbsoluteFSPath } from "swagger-ui-dist";
import { z } from "zod";
import { db, registryWrite, change } from "./config/database.ts";
import { redis } from "./config/redis.ts";
import { authenticate, blocked, HttpError, issueKey, noteFailure, requireAdmin } from "./modules/auth/auth.service.ts";
import { createUser, login } from "./modules/auth/users.ts";
import { jobs } from "./jobs/worker.ts";
import { nextSchemeStatus } from "./modules/scheme/scheme.lifecycle.ts";

import { storeDocument } from "./modules/ingestion/ingestion.service.ts";
import { amcKey, normalizedName } from "./modules/ingestion/adapters/amfi.adapter.ts";
import { freshnessHours } from "./jobs/freshness.ts";
import { mergeAmcs, mergeSchemes } from "./modules/registry/merge.ts";
import { isLinksOnly, officialUrl } from "./shared/http.ts";

const uuid = z.string().uuid();
// Query abbreviations expanded before matching. Extend with SEARCH_SYNONYMS='{"l&t":"larsen"}'.
const synonyms: Record<string, string> = { pru: "prudential" };
try { Object.assign(synonyms, JSON.parse(process.env.SEARCH_SYNONYMS || "{}")); }
catch { console.warn(JSON.stringify({ event: "search_synonyms_invalid" })); }
const limit = z.coerce.number().int().min(1).max(50).default(20);
const documentTypes = z.enum(["SID", "KIM", "SAI", "FACTSHEET", "ADDENDUM"]);
const statuses = z.enum(["DRAFT_FILED", "WITHDRAWN", "NFO_OPEN", "NFO_CLOSED", "ACTIVE", "INACTIVE", "MERGED", "WOUND_UP", "MATURED"]);
// A document that changes on every fetch can accumulate revisions; reads only need the most recent ones.
const documentsInclude = { versions: { orderBy: [{ lastObservedAt: "desc" }, { id: "desc" }], take: 25 } } as const;
const pageParam = z.coerce.number().int().min(1).max(10000).default(1);

function revision(version) {
  const { id, source, url, resolvedUrl, health, firstSeenAt, lastVerifiedAt, documentDate, effectiveDate, contentHash } = version;
  // linkOnly: the publisher's policy forbids fetching these PDFs, so health can never be confirmed (it stays UNVERIFIED).
  let linkOnly = false;
  try { linkOnly = isLinksOnly(new URL(url)); } catch { /* stored URLs are validated on write */ }
  return { id, source, url: health === "BROKEN" ? null : resolvedUrl || url, health, linkOnly, firstSeenAt, lastVerifiedAt, documentDate, effectiveDate, contentHash };
}

function currentDocs(documents) {
  const result = {};
  for (const doc of documents) {
    if (doc.draft && doc.variant === "superseded") continue; // replaced by a later filing; still in /documents history
    const sources = new Map();
    for (const version of doc.versions) {
      const key = version.source + ":" + version.url;
      const group = sources.get(key);
      if (!group) sources.set(key, { firstSeen: +version.firstSeenAt, latest: version });
      else if (+version.firstSeenAt < group.firstSeen) group.firstSeen = +version.firstSeenAt;
    }
    const choices = [...sources.values()].sort((left, right) => right.firstSeen - left.firstSeen);
    const record = (choices.find(item => item.latest.health !== "BROKEN") || choices[0])?.latest;
    if (record) (result[doc.draft ? "draft" : doc.type] ||= []).push({ documentId: doc.id, title: doc.title, baseId: doc.baseId, period: doc.period, variant: doc.variant, ...revision(record) });
  }
  return result;
}

let draining = false;
export function setDraining() { draining = true; }
export const app = express();
app.disable("x-powered-by");
if (process.env.TRUST_PROXY) app.set("trust proxy", /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY);
app.use((req, res, next) => {
  const supplied = req.get("x-request-id");
  const id = supplied && /^[\w.-]{1,64}$/.test(supplied) ? supplied : randomUUID();
  res.set("X-Request-Id", id);
  const started = performance.now();
  res.on("finish", () => {
    if (req.path === "/healthz" || req.path === "/readyz") return;
    console.log(JSON.stringify({ event: "request", id, method: req.method, path: req.originalUrl.split("?")[0], status: res.statusCode,
      ms: Math.round(performance.now() - started), client: (req as any).client?.id }));
  });
  next();
});
app.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  next();
});
app.use(express.json({ limit: "32kb" }));
// PostgreSQL text cannot hold a NUL byte, so one anywhere in the query or body would surface as a 500. Reject it as a 400.
const nul = String.fromCharCode(0);
const hasNul = (value: unknown, depth = 0): boolean => typeof value === "string" ? value.includes(nul)
  : depth < 8 && value !== null && typeof value === "object" && Object.entries(value).some(([key, item]) => key.includes(nul) || hasNul(item, depth + 1));
app.use((req, _res, next) => {
  if (hasNul(req.query) || hasNul(req.body) || req.path.includes(nul)) return next(new HttpError(400, "Control characters are not allowed"));
  next();
});
app.get("/healthz", (_req, res) => res.json({ status: "ok" }));
app.get("/readyz", async (_req, res) => {
  if (draining) return res.status(503).json({ status: "draining" });
  try { await db.$queryRaw`SELECT 1`; res.json({ status: "ready" }); }
  catch { res.status(503).json({ status: "unready" }); }
});
const api = express.Router();
app.use("/v1", api);
// The interactive demo (documentation pages plus a one-hour demo token) exists only in development. The documentation pages
// alone can be switched on in any environment with ENABLE_DOCS=true; every call from them still needs a bearer key.
const demo = process.env.APP_ENV === "development" && process.env.ENABLE_SWAGGER_AUTH === "true";
if (demo || process.env.ENABLE_DOCS === "true") {
  app.get("/openapi.json", (_req, res) => {
    res.type("json").sendFile(fileURLToPath(new URL("../docs/openapi.yaml", import.meta.url)));
  });
  app.get(/^\/swagger$/, (_req, res) => res.redirect("/swagger/"));
  app.use("/swagger/", express.static(getAbsoluteFSPath(), { index: false }));
  app.get("/swagger/", (_req, res) => {
    res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>MF Scheme Document Registry API</title>
<link rel="stylesheet" href="/swagger/swagger-ui.css"></head>
<body><div id="swagger-ui"></div><script src="/swagger/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:"/openapi.json",dom_id:"#swagger-ui",validatorUrl:null});</script></body></html>`);
  });
}
if (demo) {
  api.post("/auth/demo-token", async (req, res) => {
    if (!req.is("application/json")) throw new HttpError(415, "Content-Type must be application/json");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    const { token } = await db.$transaction(async tx => {
      const client = await tx.apiClient.upsert({
        where: { name: "swagger-local-demo" },
        update: {},
        create: { name: "swagger-local-demo", scope: "read", rateLimit: 100 },
      });
      if (client.scope !== "read") throw new HttpError(409, "Swagger demo client must have read scope");
      return issueKey(tx, client.id, expiresAt);
    });
    res.status(201).json({ token, expiresAt });
  });
}
// The one route that needs no bearer key: it exchanges an email and password for a one-hour key.
api.post("/auth/login", async (req, res) => {
  if (!req.is("application/json")) throw new HttpError(415, "Content-Type must be application/json");
  const address = req.ip || "unknown";
  if (blocked(address)) { res.set("Retry-After", "60"); throw new HttpError(429, "Too many failed attempts"); }
  const body = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(200),
    role: z.enum(["user", "admin"]) }).parse(req.body);
  try {
    res.json(await login(body.email, body.password, body.role));
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) noteFailure(address);
    throw error;
  }
});
api.use(authenticate);

const searchCache = new Map<string, { expires: number; rows: Promise<any[]> }>();
const searchCacheTtlMs = 5000;
const searchCacheNamespace = createHash("sha256").update(process.env.DATABASE_URL ?? "").digest("hex");

function localSearchEntry(key: string, loadRows: () => Promise<any[]>) {
  const hit = searchCache.get(key);
  if (hit && hit.expires > Date.now()) return hit;
  if (searchCache.size >= 500) searchCache.delete(searchCache.keys().next().value);
  const entry = { expires: Date.now() + searchCacheTtlMs, rows: loadRows() };
  searchCache.set(key, entry);
  void entry.rows.catch(() => {
    if (searchCache.get(key) === entry) searchCache.delete(key);
  });
  return entry;
}

async function cachedSearch(key: string, loadRows: () => Promise<any[]>) {
  if (redis?.status !== "ready") return localSearchEntry(key, loadRows).rows;

  const cacheKey = "mf-registry:search:v1:" + searchCacheNamespace + ":" +
    createHash("sha256").update(key).digest("hex");
  try {
    const cached = await redis.get(cacheKey);
    if (cached !== null) {
      const rows = JSON.parse(cached);
      if (Array.isArray(rows)) return rows;
    }
  } catch {
    return localSearchEntry(key, loadRows).rows;
  }

  const entry = localSearchEntry(key, loadRows);
  const rows = await entry.rows;
  const remainingMs = entry.expires - Date.now();
  if (remainingMs > 0) {
    void redis.set(cacheKey, JSON.stringify(rows), "PX", remainingMs).catch(() => {});
  }
  return rows;
}

api.get("/schemes/search", async (req, res) => {
  const query = z.object({ q: z.string().trim().min(2).max(120), amc: uuid.optional(), category: z.string().max(140).optional(),
    status: statuses.optional(), docType: documentTypes.optional(), page: z.coerce.number().int().min(1).max(200).default(1), limit }).parse(req.query);
  const search = query.q.toLowerCase().split(/\s+/).map(word => synonyms[word] ?? word).join(" ");
  const { q: _q, ...filters } = query;
  // The planner underestimates trigram operator cost on small tables and chooses a sequential scan whose cost grows with
  // the catalogue. Steering this one query to the GIN indexes keeps it flat; it is scoped to the transaction only.
  const rows = await cachedSearch(JSON.stringify([search, filters]), () => db.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('enable_seqscan', 'off', true)`;
    return tx.$queryRaw`
    WITH matches AS (
      SELECT id AS "schemeId", name FROM "Scheme"
      WHERE lower(name) % ${search} OR lower(name) %> ${search}
      UNION ALL
      SELECT "schemeId", name FROM "SchemeAlias"
      WHERE lower(name) % ${search} OR lower(name) %> ${search}
    ), candidates AS (
      SELECT s.id, s.name, s.status, s.category, s."amcId", a.name AS "amcName", m.name AS "matchedName",
        greatest(similarity(lower(m.name), ${search}), word_similarity(${search}, lower(m.name))) AS score
      FROM matches m JOIN "Scheme" s ON s.id=m."schemeId" JOIN "Amc" a ON a.id=s."amcId"
      WHERE (${query.amc ?? null}::uuid IS NULL OR s."amcId"=${query.amc ?? null}::uuid)
        AND (${query.status ?? null}::text IS NULL OR s.status::text=${query.status ?? null})
        AND (${query.category ?? null}::text IS NULL OR lower(s.category)=lower(${query.category ?? null}::text))
        AND (${query.docType ?? null}::text IS NULL OR EXISTS (
          SELECT 1 FROM "Document" d WHERE d.type::text=${query.docType ?? null} AND NOT d.draft
          AND ((d.type='SAI' OR EXISTS (SELECT 1 FROM "Document" base WHERE base.id=d."baseId" AND base.type='SAI')) AND d."amcId"=s."amcId" OR EXISTS (
            SELECT 1 FROM "DocumentScheme" ds WHERE ds."documentId"=d.id AND ds."schemeId"=s.id))))
    ), ranked AS (
      SELECT DISTINCT ON (id) * FROM candidates ORDER BY id, score DESC, ("matchedName"=name) DESC, "matchedName"
    )
    SELECT * FROM ranked ORDER BY score + (CASE WHEN status='ACTIVE' THEN 0.05 ELSE 0 END) DESC, score DESC, id
    LIMIT ${query.limit + 1} OFFSET ${(query.page - 1) * query.limit}
  `;
  }));
  res.json({ items: rows.slice(0, query.limit), page: query.page, hasMore: rows.length > query.limit });
});

api.get("/schemes/:id/documents", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const query = z.object({ type: documentTypes.optional(), page: z.coerce.number().int().min(1).max(10000).default(1), limit }).parse(req.query);
  const scheme = await db.scheme.findUnique({ where: { id } });
  if (!scheme) throw new HttpError(404, "Scheme not found");
  const documents = await db.document.findMany({
    where: { type: query.type,
      OR: [{ schemes: { some: { schemeId: id } } }, { amcId: scheme.amcId, OR: [{ type: "SAI" }, { type: "ADDENDUM", base: { type: "SAI" } }] }] },
    select: { id: true, type: true, draft: true, title: true, baseId: true, period: true },
  });
  const byId = new Map(documents.map(document => [document.id, document]));
  const rows = documents.length ? await db.documentVersion.findMany({
    where: { documentId: { in: [...byId.keys()] } }, take: query.limit + 1, skip: (query.page - 1) * query.limit,
    orderBy: [{ firstSeenAt: "desc" }, { id: "desc" }],
  }) : [];
  res.json({ items: rows.slice(0, query.limit).map(row => {
    const document = byId.get(row.documentId)!;
    return { ...revision(row), documentId: row.documentId, type: document.type, draft: document.draft,
      title: document.title, baseId: document.baseId, period: document.period };
  }), page: query.page, hasMore: rows.length > query.limit });
});

api.get("/schemes/:id", async (req, res) => {
  let id = uuid.parse(req.params.id);
  const follow = z.enum(["true", "false"]).default("false").parse(req.query.follow);
  const seen = new Set<string>();
  let scheme;
  do {
    if (seen.has(id)) throw new HttpError(409, "Scheme succession contains a cycle");
    seen.add(id);
    scheme = await db.scheme.findUnique({ where: { id }, include: { aliases: true, amc: true, plans: true,
      statusHistory: { orderBy: { recordedAt: "asc" } } } });
    if (!scheme) throw new HttpError(404, "Scheme not found");
    id = follow === "true" && scheme.status === "MERGED" ? scheme.successorId : null;
  } while (id);
  const docs = await db.document.findMany({ where: { OR: [{ schemes: { some: { schemeId: scheme.id } } }, { amcId: scheme.amcId, OR: [{ type: "SAI" }, { type: "ADDENDUM", base: { type: "SAI" } }] }] },
    include: documentsInclude });
  res.json({ ...scheme, historical: ["MERGED", "WOUND_UP", "MATURED"].includes(scheme.status), documents: currentDocs(docs) });
});

api.get("/amcs", async (_req, res) => {
  const rows = await db.amc.findMany({ orderBy: { name: "asc" }, include: { aliases: true } });
  // Only each AMC's latest factsheet month is loaded, so the response does not grow with history.
  const latest = await db.document.groupBy({ by: ["amcId"], where: { type: "FACTSHEET" }, _max: { period: true } });
  const docs = await db.document.findMany({ where: { OR: [{ type: "SAI" }, { type: "ADDENDUM", base: { type: "SAI" } },
    ...latest.filter(row => row._max.period).map(row => ({ type: "FACTSHEET" as const, amcId: row.amcId, period: row._max.period }))] },
    orderBy: { period: { sort: "desc", nulls: "last" } }, include: documentsInclude });
  const grouped = Map.groupBy(docs, doc => doc.amcId);
  res.json({ items: rows.map(row => {
    const selected = grouped.get(row.id) || [];
    const month = selected.find(doc => doc.type === "FACTSHEET")?.period;
    return { ...row, documents: currentDocs(selected.filter(doc => doc.type !== "FACTSHEET" || +doc.period === +month)) };
  }) });
});

api.get("/documents", async (req, res) => {
  const { type, amc, draft, page, limit: pageSize } = z.object({
    type: documentTypes.optional(),
    amc: uuid.optional(),
    draft: z.enum(["true", "false"]).optional(),
    page: z.coerce.number().int().min(1).max(10000).default(1),
    limit,
  }).parse(req.query);
  const rows = await db.documentVersion.findMany({
    where: { document: { type, amcId: amc, draft: draft === undefined ? undefined : draft === "true" } },
    include: { document: { select: {
      type: true, draft: true, title: true, baseId: true, period: true, variant: true,
      amcId: true, amc: { select: { name: true } },
    } } },
    orderBy: [{ firstSeenAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * pageSize,
    take: pageSize + 1,
  });
  const items = rows.slice(0, pageSize).map(({ document: { amc, ...metadata }, ...version }) => ({
    ...revision(version), documentId: version.documentId, ...metadata, amcName: amc.name,
  }));
  res.json({ items, page, hasMore: rows.length > pageSize });
});

api.get("/plans/lookup", async (req, res) => {
  const query = z.object({ isin: z.string().trim().regex(/^[A-Za-z]{2}[A-Za-z0-9]{10}$/).optional(),
    amfiCode: z.string().trim().regex(/^\d{1,12}$/).optional() })
    .refine(value => !!value.isin !== !!value.amfiCode, "Provide exactly one of isin or amfiCode").parse(req.query);
  const identifier = await db.externalIdentifier.findUnique({
    where: { system_value: query.isin ? { system: "ISIN", value: query.isin.toUpperCase() } : { system: "AMFI_CODE", value: query.amfiCode! } },
    include: { plan: { include: { scheme: { include: { amc: true } } } } },
  });
  if (!identifier) throw new HttpError(404, "Plan not found");
  const { scheme, ...plan } = identifier.plan;
  res.json({ plan: { id: plan.id, name: plan.name, planType: plan.planType, option: plan.option, active: plan.active, lastNavDate: plan.lastNavDate },
    scheme: { id: scheme.id, name: scheme.name, status: scheme.status, category: scheme.category, successorId: scheme.successorId,
      amcId: scheme.amcId, amcName: scheme.amc.name } });
});

api.get("/categories", async (_req, res) => {
  const rows = await db.scheme.groupBy({ by: ["category"], where: { category: { not: null } }, _count: { _all: true }, orderBy: { category: "asc" } });
  res.json({ items: rows.map(row => ({ category: row.category, schemes: row._count._all })) });
});

// Ingestion freshness, so a client can tell stored data from stale data.
api.get("/status", async (_req, res) => {
  const rows = await db.$queryRaw<{ name: string; lastSuccessAt: Date | null; lastFinishedAt: Date | null }[]>`
    SELECT name, max("finishedAt") FILTER (WHERE status = 'SUCCEEDED' OR (status = 'PARTIAL' AND found > 0)) AS "lastSuccessAt",
      max("finishedAt") AS "lastFinishedAt" FROM "JobRun" GROUP BY name ORDER BY name`;
  const now = Date.now();
  res.json({ generatedAt: new Date(now), jobs: rows.filter(row => Object.hasOwn(freshnessHours, row.name)).map(row => ({
    job: row.name, lastSuccessAt: row.lastSuccessAt, lastFinishedAt: row.lastFinishedAt, maxAgeHours: freshnessHours[row.name],
    stale: !row.lastSuccessAt || now - +row.lastSuccessAt > freshnessHours[row.name] * 3600000 })) });
});

api.get("/changes", async (req, res) => {
  const query = z.object({ cursor: z.string().regex(/^\d{1,18}$/).optional(), since: z.iso.datetime({ offset: true }).optional(), limit }).parse(req.query);
  const rows = await db.changeLog.findMany({ where: { seq: { gt: BigInt(query.cursor || 0) },
    ...(!query.cursor && query.since ? { changedAt: { gte: new Date(query.since) } } : {}) },
    orderBy: { seq: "asc" }, take: query.limit + 1 });
  const items = rows.slice(0, query.limit).map(row => ({ ...row, seq: String(row.seq) }));
  res.json({ items, nextCursor: items.at(-1)?.seq || query.cursor || null, hasMore: rows.length > query.limit });
});

api.use("/admin", requireAdmin);
function audit(tx, req, action: string, target: string) {
  return tx.auditLog.create({ data: { actor: req.client.id, action, target } });
}
api.post("/admin/jobs/:name/run", async (req, res) => {
  const name = req.params.name;
  if (!Object.hasOwn(jobs, name)) throw new HttpError(404, "Unknown job");
  if (name === "amfi-master" && process.env.ENABLE_AMFI !== "true") throw new HttpError(409, "Live AMFI is disabled");
  // Repeated clicks must not stack runs: an identical run still waiting in the queue is returned instead.
  const waiting = await db.jobRun.findFirst({ where: { name, status: "QUEUED", createdAt: { gt: new Date(Date.now() - 10 * 60000) } } });
  if (waiting) return res.status(200).json(waiting);
  const run = await db.$transaction(async tx => {
    const row = await tx.jobRun.create({ data: { name } });
    await audit(tx, req, "queue_job", row.id);
    return row;
  });
  res.status(202).json(run);
});
api.get("/admin/job-runs", async (req, res) => {
  const { limit: size, page } = z.object({ limit, page: pageParam }).parse(req.query);
  const rows = await db.jobRun.findMany({ orderBy: { createdAt: "desc" }, take: size + 1, skip: (page - 1) * size });
  res.json({ items: rows.slice(0, size), page, hasMore: rows.length > size });
});
api.get("/admin/job-metrics", async (_req, res) => {
  const items = await db.$queryRaw`
    SELECT name, count(*)::int AS runs,
      count(*) FILTER (WHERE status IN ('FAILED', 'PARTIAL'))::int AS "failedOrPartial",
      max("finishedAt") FILTER (WHERE status = 'SUCCEEDED') AS "lastSuccessAt",
      coalesce(sum(found),0)::int AS found, coalesce(sum(failed),0)::int AS failed,
      avg("durationMs")::float AS "meanDurationMs"
    FROM "JobRun" WHERE "createdAt" >= now() - interval '7 days'
    GROUP BY name ORDER BY name
  `;
  res.json({ windowDays: 7, items });
});
api.get("/admin/reviews", async (req, res) => {
  const { limit: size, page, reason } = z.object({ limit, page: pageParam, reason: z.string().max(80).optional() }).parse(req.query);
  const rows = await db.reviewItem.findMany({ where: { resolvedAt: null, reason }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: size + 1, skip: (page - 1) * size });
  res.json({ items: rows.slice(0, size), page, hasMore: rows.length > size });
});
api.post("/admin/reviews/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = z.object({ decision: z.enum(["dismiss", "link"]), documentId: uuid.optional(), schemeId: uuid.optional(), evidenceUrl: z.url({ protocol: /^https$/ }).optional() }).parse(req.body);
  await registryWrite(async tx => {
    const item = await tx.reviewItem.findUnique({ where: { id } });
    if (!item || item.resolvedAt) throw new HttpError(404, "Open review not found");
    if (body.decision === "link") {
      if (!body.documentId || !body.schemeId || !body.evidenceUrl) throw new HttpError(400, "Document, scheme, and evidence are required");
      const [document, scheme] = await Promise.all([tx.document.findUnique({ where: { id: body.documentId } }), tx.scheme.findUnique({ where: { id: body.schemeId } })]);
      if (!document || !scheme || document.amcId !== scheme.amcId) throw new HttpError(409, "Document and scheme must belong to the same AMC");
      await tx.documentScheme.upsert({ where: { documentId_schemeId: { documentId: document.id, schemeId: scheme.id } },
        update: {}, create: { documentId: document.id, schemeId: scheme.id, evidence: body.evidenceUrl } });
      await change(tx, "document", document.id, { schemeId: scheme.id });
    }
    await tx.reviewItem.update({ where: { id }, data: { resolvedAt: new Date() } });
    await audit(tx, req, body.decision + "_review", id);
  });
  res.sendStatus(204);
});
api.post("/admin/schemes/:id/lifecycle", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = z.object({ evidence: z.enum(["confirmed_withdrawal", "nfo_open_date_reached", "nfo_close_date_passed", "recent_nav",
    "confirmed_merger", "trustee_wind_up_notice", "confirmed_maturity_date_reached"]).optional(), effective: z.iso.date(),
    evidenceUrl: z.url({ protocol: /^https$/ }), successorId: uuid.optional(), nfoOpen: z.iso.date().optional(),
    nfoClose: z.iso.date().optional(), maturity: z.iso.date().optional() }).parse(req.body);
  const result = await registryWrite(async tx => {
    const scheme = await tx.scheme.findUnique({ where: { id } });
    if (!scheme) throw new HttpError(404, "Scheme not found");
    const current = body.evidence ? nextSchemeStatus(scheme.status, body.evidence) : undefined;
    if (body.evidence && !current) throw new HttpError(409, "Invalid status transition");
    const hasDates = body.nfoOpen || body.nfoClose || body.maturity;
    if (!current && !hasDates) throw new HttpError(409, "Invalid status transition");
    const localDay = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    if (current && body.effective > localDay) throw new HttpError(409, "Effective date is in the future");
    if (current === "MERGED") {
      if (!body.successorId || body.successorId === id) throw new HttpError(409, "A distinct successor is required");
      const successor = await tx.scheme.findUnique({ where: { id: body.successorId } });
      if (!successor || !["ACTIVE", "NFO_OPEN", "NFO_CLOSED", "INACTIVE"].includes(successor.status)) throw new HttpError(409, "Successor is unavailable");
    } else if (body.successorId) throw new HttpError(409, "Successor only applies to a merger");
    const dateFields = ["nfoOpen", "nfoClose", "maturity"] as const;
    const dateUpdate = Object.fromEntries(dateFields.filter(field => body[field]).map(field => [field, new Date(body[field])]));
    const opening = dateUpdate.nfoOpen || scheme.nfoOpen, closing = dateUpdate.nfoClose || scheme.nfoClose;
    if (opening && closing && opening > closing) throw new HttpError(409, "NFO dates are reversed");
    if (current === "NFO_OPEN" && (!opening || !closing || opening.toISOString().slice(0,10) > localDay || closing.toISOString().slice(0,10) < localDay)) {
      throw new HttpError(409, "NFO dates must contain today");
    }
    if (current === "NFO_CLOSED" && (!closing || closing.toISOString().slice(0,10) >= localDay)) {
      throw new HttpError(409, "Confirmed NFO close date has not passed");
    }
    if (current === "MATURED" && (!(dateUpdate.maturity || scheme.maturity) ||
      (dateUpdate.maturity || scheme.maturity).toISOString().slice(0,10) > localDay)) throw new HttpError(409, "Confirmed maturity date has not been reached");
    for (const field of dateFields) {
      if (!body[field] || +scheme[field] === +dateUpdate[field]) continue;
      await tx.attributeHistory.create({ data: { schemeId: id, field, previous: scheme[field]?.toISOString().slice(0,10),
        current: body[field], evidenceUrl: body.evidenceUrl, effectiveOn: new Date(body.effective) } });
    }
    // Earlier mergers into this scheme now point at its successor, so ?follow=true still reaches a live scheme.
    if (current === "MERGED") await tx.scheme.updateMany({ where: { successorId: id }, data: { successorId: body.successorId } });
    const updated = await tx.scheme.update({ where: { id }, data: { ...dateUpdate, ...(current ? { status: current,
      successorId: body.successorId, statusHistory: { create: { previous: scheme.status, current,
        effectiveOn: new Date(body.effective), evidenceUrl: body.evidenceUrl } } } : {}) } });
    await change(tx, "scheme", id, { status: updated.status });
    await audit(tx, req, "scheme_lifecycle", id);
    return updated;
  });
  res.json(result);
});
api.post("/admin/documents", async (req, res) => {
  const body = z.object({ amcId: uuid, title: z.string().trim().min(1).max(300).optional(), type: documentTypes, url: z.url({ protocol: /^https$/ }),
    evidenceUrl: z.url({ protocol: /^https$/ }), schemeIds: z.array(uuid).max(100).default([]),
    baseId: uuid.optional(), date: z.iso.date().optional(), effectiveDate: z.iso.date().optional(),
    period: z.iso.date().optional(), variant: z.string().trim().min(1).max(100).optional(),
    draft: z.boolean().default(false), reviewId: uuid.optional() }).parse(req.body);
  let url: URL, evidence: URL;
  try { url = officialUrl(body.url); evidence = officialUrl(body.evidenceUrl); }
  catch { throw new HttpError(400, "An approved official URL is required"); }
  if (!/\.pdf$/i.test(url.pathname)) throw new HttpError(400, "A PDF link is required");
  if (body.draft && body.type !== "SID") throw new HttpError(400, "Only draft SIDs are supported");
  // The scraper keys drafts by their SEBI filing page, so an admin entry must use that page as evidence or it would duplicate.
  if (body.draft && !(evidence.hostname === "www.sebi.gov.in" && evidence.pathname.startsWith("/filings/mutual-funds/"))) {
    throw new HttpError(400, "A draft needs the SEBI filing page as evidenceUrl");
  }
  if (body.type === "ADDENDUM" && (!body.baseId || !body.effectiveDate)) throw new HttpError(400, "Addenda require a base document and effective date");
  if (body.type !== "ADDENDUM" && body.baseId) throw new HttpError(400, "Only addenda have a base document");
  if (body.type === "FACTSHEET" && !body.period?.endsWith("-01")) throw new HttpError(400, "Factsheet period must be the first day of its month");
  const result = await registryWrite(async tx => {
    const schemeIds = [...new Set(body.schemeIds)].sort();
    const fund = await tx.amc.findUnique({ where: { id: body.amcId } });
    if (!fund) throw new HttpError(404, "AMC not found");
    if (schemeIds.length !== await tx.scheme.count({ where: { id: { in: schemeIds }, amcId: fund.id } })) {
      throw new HttpError(409, "All schemes must belong to the chosen AMC");
    }
    if (body.type === "SID" && schemeIds.length !== 1) throw new HttpError(400, "A SID must cover one scheme");
    if (body.type === "KIM" && !schemeIds.length) throw new HttpError(400, "KIM coverage is required");
    if (body.baseId && !await tx.document.findFirst({ where: { id: body.baseId, amcId: fund.id } })) throw new HttpError(409, "Base document is unavailable");
    if (body.reviewId && !await tx.reviewItem.findFirst({ where: { id: body.reviewId, resolvedAt: null } })) throw new HttpError(404, "Open review not found");
    const source = url.hostname === "www.sebi.gov.in" ? "SEBI" : url.hostname === "portal.amfiindia.com" ? "AMFI" : "AMC";
    if (source === "AMFI" && process.env.ENABLE_AMFI !== "true") throw new HttpError(409, "AMFI is disabled");
    const naturalKey = body.type === "ADDENDUM" ? JSON.stringify([fund.id, body.type, body.baseId, url.pathname]) :
      body.type === "FACTSHEET" ? JSON.stringify([fund.sourceKey, body.type, new Date(body.period), body.variant || "consolidated"]) :
      body.draft ? JSON.stringify(["SEBI", "DRAFT", evidence.href]) : JSON.stringify([fund.id, body.type, ...schemeIds]);
    await storeDocument(tx, { naturalKey, amcId: fund.id, title: body.title, type: body.type, url: url.href, source,
      schemeIds, draft: body.draft, baseId: body.baseId, period: body.period && new Date(body.period),
      variant: body.variant, date: body.date && new Date(body.date), effectiveDate: body.effectiveDate && new Date(body.effectiveDate) },
    { url: evidence.href, body: Buffer.from(JSON.stringify({ adminEvidence: evidence.href })) });
    if (body.reviewId) await tx.reviewItem.update({ where: { id: body.reviewId }, data: { resolvedAt: new Date() } });
    const document = await tx.document.findUniqueOrThrow({ where: { naturalKey } });
    await audit(tx, req, "record_document", document.id);
    return document;
  });
  res.status(201).json(result);
});

// --- Catalogue management: AMCs and schemes can be added without touching the database ---
api.post("/admin/amcs", async (req, res) => {
  const body = z.object({ name: z.string().trim().min(2).max(200), sourceKey: z.string().trim().toLowerCase().min(2).max(100).optional() }).parse(req.body);
  const result = await registryWrite(async tx => {
    const sourceKey = body.sourceKey || amcKey(body.name);
    if (!sourceKey) throw new HttpError(400, "Could not derive an AMC key from the name");
    const taken = await tx.amc.findUnique({ where: { sourceKey } });
    if (taken) throw new HttpError(409, "An AMC with this key already exists");
    const fund = await tx.amc.create({ data: { name: body.name, sourceKey } });
    await change(tx, "amc", fund.id, {});
    await audit(tx, req, "create_amc", fund.id);
    return fund;
  });
  res.status(201).json(result);
});
api.post("/admin/amcs/:id/aliases", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = z.object({ name: z.string().trim().min(2).max(200) }).parse(req.body);
  const result = await registryWrite(async tx => {
    const fund = await tx.amc.findUnique({ where: { id } });
    if (!fund) throw new HttpError(404, "AMC not found");
    const owner = await tx.amc.findUnique({ where: { sourceKey: amcKey(body.name) } });
    if (owner && owner.id !== id) throw new HttpError(409, "That name already identifies a different AMC; merge them instead");
    const alias = await tx.amcAlias.upsert({ where: { amcId_name: { amcId: id, name: body.name } }, update: {}, create: { amcId: id, name: body.name } });
    await audit(tx, req, "add_amc_alias", id);
    return alias;
  });
  res.status(201).json(result);
});
// A rebrand or acquisition: schemes and documents move to the surviving AMC, and the old identity stays as an alias
// so the next AMFI sync and SEBI draft match resolve to the surviving record.
api.post("/admin/amcs/:id/merge", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { intoId } = z.object({ intoId: uuid }).parse(req.body);
  if (id === intoId) throw new HttpError(409, "An AMC cannot be merged into itself");
  const result = await registryWrite(async tx => {
    const [from, into] = await Promise.all([tx.amc.findUnique({ where: { id } }), tx.amc.findUnique({ where: { id: intoId } })]);
    if (!from || !into) throw new HttpError(404, "AMC not found");
    const moved = await mergeAmcs(tx, id, intoId);
    await audit(tx, req, "merge_amc", id + ">" + intoId);
    return moved;
  });
  res.json(result);
});
api.post("/admin/schemes", async (req, res) => {
  const body = z.object({ amcId: uuid, name: z.string().trim().min(2).max(300), category: z.string().trim().max(140).optional(),
    status: z.enum(["DRAFT_FILED", "NFO_OPEN", "ACTIVE", "INACTIVE"]).default("INACTIVE"), evidenceUrl: z.url({ protocol: /^https$/ }),
    aliases: z.array(z.string().trim().min(2).max(300)).max(20).default([]),
    nfoOpen: z.iso.date().optional(), nfoClose: z.iso.date().optional() }).parse(req.body);
  const result = await registryWrite(async tx => {
    const fund = await tx.amc.findUnique({ where: { id: body.amcId } });
    if (!fund) throw new HttpError(404, "AMC not found");
    const wanted = new Set([body.name, ...body.aliases].map(normalizedName));
    const existing = await tx.scheme.findMany({ where: { amcId: fund.id }, include: { aliases: true } });
    if (existing.some(row => [row.name, ...row.aliases.map(alias => alias.name)].some(name => wanted.has(normalizedName(name))))) {
      throw new HttpError(409, "A scheme with this name or alias already exists for the AMC");
    }
    if (body.nfoOpen && body.nfoClose && body.nfoOpen > body.nfoClose) throw new HttpError(409, "NFO dates are reversed");
    const scheme = await tx.scheme.create({ data: { name: body.name, amcId: fund.id, category: body.category, status: body.status,
      nfoOpen: body.nfoOpen ? new Date(body.nfoOpen) : undefined, nfoClose: body.nfoClose ? new Date(body.nfoClose) : undefined,
      aliases: { create: body.aliases.map(name => ({ name, evidence: body.evidenceUrl })) },
      statusHistory: { create: { current: body.status, evidenceUrl: body.evidenceUrl, effectiveOn: new Date() } } } });
    // The lifecycle job only acts on dates that have recorded evidence, so record them here.
    for (const field of ["nfoOpen", "nfoClose"] as const) {
      if (body[field]) await tx.attributeHistory.create({ data: { schemeId: scheme.id, field, previous: null, current: body[field],
        evidenceUrl: body.evidenceUrl, effectiveOn: new Date() } });
    }
    await change(tx, "scheme", scheme.id, {});
    await audit(tx, req, "create_scheme", scheme.id);
    return scheme;
  });
  res.status(201).json(result);
});
api.patch("/admin/schemes/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = z.object({ name: z.string().trim().min(2).max(300).optional(), category: z.string().trim().max(140).optional(),
    evidenceUrl: z.url({ protocol: /^https$/ }) }).refine(value => value.name || value.category, "Nothing to change").parse(req.body);
  const result = await registryWrite(async tx => {
    const scheme = await tx.scheme.findUnique({ where: { id } });
    if (!scheme) throw new HttpError(404, "Scheme not found");
    const data: any = {};
    if (body.name && body.name !== scheme.name) {
      await tx.schemeAlias.upsert({ where: { schemeId_name: { schemeId: id, name: scheme.name } }, update: {},
        create: { schemeId: id, name: scheme.name, evidence: body.evidenceUrl } });
      data.name = body.name;
    }
    if (body.category && body.category !== scheme.category) {
      await tx.attributeHistory.create({ data: { schemeId: id, field: "category", previous: scheme.category, current: body.category,
        evidenceUrl: body.evidenceUrl, effectiveOn: new Date() } });
      data.category = body.category;
    }
    if (!Object.keys(data).length) return scheme;
    const updated = await tx.scheme.update({ where: { id }, data });
    await change(tx, "scheme", id, data);
    await audit(tx, req, "update_scheme", id);
    return updated;
  });
  res.json(result);
});
// Folds a duplicate scheme (for example a seed placeholder) into the one AMFI identified.
api.post("/admin/schemes/:id/merge", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { intoId } = z.object({ intoId: uuid }).parse(req.body);
  if (id === intoId) throw new HttpError(409, "A scheme cannot be merged into itself");
  const result = await registryWrite(async tx => {
    const [from, into] = await Promise.all([tx.scheme.findUnique({ where: { id } }), tx.scheme.findUnique({ where: { id: intoId } })]);
    if (!from || !into) throw new HttpError(404, "Scheme not found");
    if (from.amcId !== into.amcId) throw new HttpError(409, "Schemes must belong to the same AMC");
    await mergeSchemes(tx, id, intoId);
    await audit(tx, req, "merge_scheme", id + ">" + intoId);
    return { schemeId: intoId };
  });
  res.json(result);
});
api.get("/admin/clients", async (_req, res) => {
  const clients = await db.apiClient.findMany({ orderBy: { name: "asc" },
    select: { id: true, name: true, scope: true, rateLimit: true, keys: { select: { id: true, prefix: true, expiresAt: true, revokedAt: true } } } });
  res.json({ items: clients });
});
api.patch("/admin/clients/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = z.object({ scope: z.enum(["read", "admin"]).optional(), rateLimit: z.number().int().min(1).max(100000).optional() })
    .refine(value => value.scope || value.rateLimit, "Nothing to change").parse(req.body);
  if (id === (req as any).client.id && body.scope === "read") throw new HttpError(409, "You cannot remove your own admin scope");
  const result = await db.$transaction(async tx => {
    if (!await tx.apiClient.findUnique({ where: { id } })) throw new HttpError(404, "Client not found");
    const client = await tx.apiClient.update({ where: { id }, data: body });
    await audit(tx, req, "update_client", id);
    return client;
  });
  res.json(result);
});

api.post("/admin/clients", async (req, res) => {
  const body = z.object({ name: z.string().trim().min(1).max(100), scope: z.enum(["read", "admin"]),
    rateLimit: z.number().int().min(1).max(100000).default(600) }).parse(req.body);
  const result = await db.$transaction(async tx => {
    const client = await tx.apiClient.create({ data: body });
    await audit(tx, req, "create_client", client.id);
    return { client, ...await issueKey(tx, client.id) };
  });
  res.status(201).json(result);
});
api.post("/admin/users", async (req, res) => {
  const body = z.object({ email: z.string().trim().email().max(254), password: z.string().min(10).max(200),
    role: z.enum(["user", "admin"]) }).parse(req.body);
  const user = await createUser(body.email, body.password, body.role);
  await db.auditLog.create({ data: { actor: (req as any).client.id, action: "create_user", target: user.id } });
  res.status(201).json({ id: user.id, email: user.email, role: user.role });
});
api.post("/admin/keys/:id/:action", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const action = z.enum(["rotate", "revoke"]).parse(req.params.action);
  const result = await registryWrite(async tx => {
    const existing = await tx.apiKey.findUnique({ where: { id } });
    if (!existing || existing.revokedAt || (action === "rotate" && existing.expiresAt)) throw new HttpError(404, "Active key not found");
    const data = action === "rotate" ? { expiresAt: new Date(Date.now() + 15 * 60000) } : { revokedAt: new Date() };
    await tx.apiKey.update({ where: { id }, data });
    await audit(tx, req, action + "_key", id);
    return action === "rotate" ? { ...await issueKey(tx, existing.clientId), oldKeyExpiresAt: data.expiresAt } : { revoked: true };
  });
  res.json(result);
});

app.use((_req, _res, next) => next(new HttpError(404, "Endpoint not found")));
app.use((error, _req, res, _next) => {

  // The write lock is held by a long ingestion run: ask the client to retry rather than hang or fail opaquely.
  const busy = /55P03|lock timeout/i.test(String(error?.meta?.code ?? "") + " " + String(error?.message ?? ""));
  const status = busy ? 503 : error instanceof z.ZodError ? 400 : error.code === "P2002" ? 409 : error.status || 500;
  if (busy) res.set("Retry-After", "5");
  if (status >= 500 && !busy) console.error(error);
  res.status(status).type("application/problem+json").json({ type: "about:blank", status,
    title: busy ? "The registry is busy with an ingestion run; retry shortly" : status >= 500 ? "Internal server error" : error instanceof z.ZodError ? "Invalid request" : error.message,
    ...(error instanceof z.ZodError ? { errors: error.issues } : {}) });
});
