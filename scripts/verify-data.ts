import { load } from "cheerio";
import { createHash } from "node:crypto";
import { db } from "../src/config/database.ts";
import { parseDraftPdf, parseDrafts } from "../src/modules/ingestion/adapters/sebi.adapter.ts";
import { parse360, parsePpfas, parsePpfasOffers } from "../src/modules/ingestion/adapters/amc/factsheets.ts";
import { parsePpfasAddenda } from "../src/modules/ingestion/adapters/amc/ppfas-addenda.ts";
import { sources } from "../src/modules/ingestion/ingestion.config.ts";
import { decodePage, fetchSource, getPage, isLinksOnly, officialUrl } from "../src/shared/http.ts";

const live = process.argv.includes("--live");
const api = process.argv.includes("--api");
const errors: string[] = [];
const gaps: string[] = [];
const counts: Record<string, number> = {};
const samples: Record<string, unknown> = {};
const expectedSources = new Map<string, Set<string>>();
const decoded = new Map<string, unknown[]>();
const sha = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
const nameKey = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const day = (value: Date | null) => value?.toISOString().slice(0, 10);
const factKey = (url: string, period?: string, variant?: string | null) => JSON.stringify([url, period, variant]);
const parsers = new Map([
  [sources.ppfas, parsePpfas], [sources.one, parse360], [sources.offers, parsePpfasOffers], [sources.addenda, parsePpfasAddenda],
]);
function check(condition: unknown, message: string) {
  if (!condition) errors.push(message);
}

async function verifyApi(documents) {
  const token = process.env.VERIFY_API_TOKEN;
  const root = new URL(process.env.VERIFY_API_URL || "http://127.0.0.1:3000");
  if (!token) throw new Error("Set VERIFY_API_TOKEN to a local read or admin bearer key");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(root.hostname) || root.protocol !== "http:") {
    throw new Error("The API checker expects a loopback HTTP address");
  }
  async function get(path: string) {
    const response = await fetch(new URL(path, root), {
      headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(path + " returned HTTP " + response.status);
    return response.json();
  }
  const funds = (await get("/v1/amcs")).items;
  for (const sourceKey of ["ppfas", "360 one"]) {
    const fund = funds.find(row => row.sourceKey === sourceKey);
    const candidates = documents.filter(row => row.amc.sourceKey === sourceKey && row.type === "FACTSHEET");
    const latest = candidates.map(row => day(row.period)).sort().at(-1);
    const expected = candidates.filter(row => day(row.period) === latest).map(row => row.id).sort();
    const actual = (fund?.documents?.FACTSHEET ?? []).map(row => row.documentId).sort();
    check(expected.length > 0 && JSON.stringify(expected) === JSON.stringify(actual), sourceKey + " latest factsheet groups differ from the database");
    samples[sourceKey + " latest"] = (fund?.documents?.FACTSHEET ?? []).map(({ url, period, variant, health }) => ({ url, period, variant, health }));
  }
  const offer = documents.find(row => row.amc.sourceKey === "ppfas" && row.type === "SID" && !row.draft &&
    row.schemes.some(link => link.scheme.name === "Parag Parikh Flexi Cap Fund"));
  if (!offer) throw new Error("Parag Parikh Flexi Cap Fund SID is missing");
  const scheme = offer.schemes.find(link => link.scheme.name === "Parag Parikh Flexi Cap Fund").scheme;
  const detail = await get("/v1/schemes/" + scheme.id);
  const history = await get("/v1/schemes/" + scheme.id + "/documents?type=SID");
  for (const type of ["SID", "KIM", "SAI"]) {
    const rows = detail.documents?.[type] ?? [];
    check(rows.length > 0 && rows.every(row => documents.some(doc => doc.id === row.documentId && doc.type === type &&
      (type === "SAI" ? doc.amcId === scheme.amcId : doc.schemes.some(link => link.schemeId === scheme.id)))),
    "API published unexpected coverage for " + scheme.name + " " + type);
  }
  check(history.items.some(row => row.documentId === offer.id && !row.draft), "Scheme history omitted the final SID");
  const draft = documents.find(row => row.draft && row.schemes.some(link => link.scheme.name === "Axis Nifty Pharma Index Fund"));
  if (draft) {
    const draftDetail = await get("/v1/schemes/" + draft.schemes[0].schemeId);
    check(draftDetail.documents.draft?.some(row => row.documentId === draft.id) &&
      !draftDetail.documents.SID?.some(row => row.documentId === draft.id), "SEBI draft is missing or shown as a final SID");
  }
  samples[scheme.name] = Object.fromEntries(["SID", "KIM", "SAI"].map(type =>
    [type, (detail.documents?.[type] ?? []).map(({ url, health }) => ({ url, health }))]));
  return { checked: true };
}

try {
  const documents = await db.document.findMany({
    include: { amc: true, base: true, schemes: { include: { scheme: { include: { aliases: true } } } },
      versions: { orderBy: [{ lastObservedAt: "desc" }, { id: "desc" }] } },
  });
  const recentJobs = await db.jobRun.findMany({
    orderBy: { createdAt: "desc" }, distinct: ["name"],
    select: { name: true, status: true, found: true, failed: true, finishedAt: true }, take: 30,
  });
  const reviews = await db.reviewItem.groupBy({ by: ["reason"], where: { resolvedAt: null }, _count: true });
  check(documents.length > 0, "No documents found. Run the ingestion jobs first.");
  const pages = await db.sourcePage.findMany({ where: { id: { in: [...new Set(documents.flatMap(row =>
    row.versions.map(version => version.sourcePageId)))] } } });
  const byPage = new Map(pages.map(row => [row.id, row]));
  for (const page of pages) check(sha(page.body) === page.hash, "Stored snapshot checksum differs: " + page.id);

  let versions = 0;
  let checked = 0;
  let withoutParser = 0;
  for (const doc of documents) {
    const label = doc.amc.sourceKey + " " + doc.type + (doc.draft ? " draft" : "");
    counts[label] = (counts[label] || 0) + 1;
    check(doc.versions.length > 0, "Document has no version: " + doc.id);
    check(doc.schemes.every(link => link.scheme.amcId === doc.amcId), "Cross-AMC coverage: " + doc.id);
    if (doc.type === "ADDENDUM") check(doc.base?.amcId === doc.amcId, "Addendum base is missing or in another AMC: " + doc.id);
    for (const version of doc.versions) {
      versions++;
      const url = officialUrl(version.url);
      check(/\.pdf$/i.test(url.pathname), "Document link lacks a PDF path: " + version.url);
      if (version.resolvedUrl) officialUrl(version.resolvedUrl);
      if (isLinksOnly(url)) check(!version.contentHash && !version.lastVerifiedAt, "A links-only URL has byte-verification metadata: " + version.url);
      if (version.contentHash) check(/^[0-9a-f]{64}$/.test(version.contentHash), "Malformed PDF checksum: " + version.id);
      const page = byPage.get(version.sourcePageId);
      if (!page) { errors.push("Missing source snapshot: " + version.id); continue; }
      const html = () => decodePage({ headers: {}, body: Buffer.from(page.body) });
      if (html().startsWith('{"adminEvidence":')) { withoutParser++; continue; }
      if (version.source === "SEBI" && doc.draft && page.url.includes("/filings/mutual-funds/")) {
        check(doc.type === "SID" && doc.schemes.length === 1, "Draft coverage differs: " + doc.id);
        check(parseDraftPdf(html(), page.url) === version.url, "SEBI snapshot links to another PDF: " + version.url);
        const $ = load(html());
        const filing = $("iframe[title]").first().attr("title") || $("h1").first().text().trim();
        if (filing && doc.schemes.length === 1) {
          const scheme = doc.schemes[0].scheme;
          const titles = [scheme.name, ...scheme.aliases.map(alias => alias.name)].map(nameKey);
          check(titles.includes(nameKey(filing)), "SEBI filing title differs from linked scheme: " + filing);
        }
        checked++;
        const keys = expectedSources.get(sources.drafts) ?? new Set();
        keys.add(page.url);
        expectedSources.set(sources.drafts, keys);
        continue;
      }
      const parser = parsers.get(page.url);
      if (!parser) { withoutParser++; continue; }
      if (!decoded.has(page.id)) decoded.set(page.id, parser(html(), page.url));
      const rows: any[] = decoded.get(page.id)!;
      const matches = rows.filter(row => row.url === version.url);
      const match = doc.type === "FACTSHEET" ? matches.find(row => day(doc.period) === day(row.period) && doc.variant === row.variant) : matches[0];
      check(match, "Version URL or edition absent from its source snapshot: " + version.url);
      checked++;
      if (!match) continue;
      if (doc.type === "FACTSHEET" && matches.some(row => day(row.period) !== day(doc.period))) {
        const message = "Publisher reuses one PDF across editions: " + version.url;
        if (!gaps.includes(message)) gaps.push(message);
      }
      if (page.url === sources.offers) {
        check(doc.type === match.type, "Offer document type differs: " + version.url);
        if (match.scheme && doc.schemes.length) check(doc.schemes.length === 1 && doc.schemes.some(({ scheme }) =>
          [scheme.name, ...scheme.aliases.map(alias => alias.name)].some(name => nameKey(name) === nameKey(match.scheme))),
        "Offer linked to a different scheme: " + version.url);
      }
      if (page.url === sources.addenda) check(doc.base?.type === "SAI" && match.targets.join() === "SAI",
        "Automatic addendum target differs: " + version.url);
      const keys = expectedSources.get(page.url) ?? new Set();
      keys.add(doc.type === "FACTSHEET" ? factKey(version.url, day(doc.period), doc.variant) : version.url);
      expectedSources.set(page.url, keys);
    }
  }

  const sourceComparison = [];
  if (live) for (const url of [sources.ppfas, sources.one, sources.offers, sources.addenda, sources.drafts]) {
    try {
      const page = await getPage(url);
      const rows: any[] = (parsers.get(url) ?? parseDrafts)(decodePage(page), page.url);
      const current = new Set(rows.filter(row => url !== sources.addenda || row.targets.join() === "SAI").map(row =>
        url === sources.drafts ? row.detailUrl : row.period ? factKey(row.url, day(row.period), row.variant) : row.url));
      const stored = expectedSources.get(url) ?? new Set<string>();
      sourceComparison.push({ url, published: rows.length, comparable: current.size,
        presentInRegistry: [...current].filter(key => stored.has(key)).length,
        listingOnly: [...current].filter(key => !stored.has(key)), registryOnly: [...stored].filter(key => !current.has(key)) });
    } catch (error) { gaps.push("Live comparison unavailable for " + url + ": " + String(error)); }
  }
  if (withoutParser) gaps.push(withoutParser + " version(s) use other evidence and could not be replayed by the built-in parsers");
  const pdfSamples = [];
  if (live) {
    const latest = documents.filter(row => row.amc.sourceKey === "360 one" && row.type === "FACTSHEET")
      .map(row => day(row.period)).sort().at(-1);
    const examples = documents.filter(row => row.amc.sourceKey === "360 one" && row.type === "FACTSHEET" && day(row.period) === latest);
    const axis = documents.find(row => row.draft && row.schemes.some(link => link.scheme.name === "Axis Nifty Pharma Index Fund"));
    if (axis) examples.push(axis);
    for (const doc of examples) {
      const version = doc.versions[0];
      if (!version || isLinksOnly(officialUrl(version.url))) continue;
      try {
        const response = await fetchSource(version.url);
        const validPdf = response.status === 200 && response.body.subarray(0, 5).equals(Buffer.from("%PDF-"));
        const actualHash = validPdf ? sha(response.body) : null;
        pdfSamples.push({ url: response.url, status: response.status, validPdf, actualHash,
          comparison: !version.contentHash || !actualHash ? null : version.contentHash === actualHash });
        if (!validPdf) gaps.push("Sample URL did not return PDF bytes: " + version.url);
        if (actualHash && version.contentHash && actualHash !== version.contentHash) gaps.push("Sample PDF changed since it was hashed: " + version.url);
      } catch (error) { gaps.push("Sample PDF unavailable for " + version.url + ": " + String(error)); }
    }
  }
  const apiResult = api ? await verifyApi(documents) : { checked: false };
  console.log(JSON.stringify({ documents: documents.length, versions, snapshots: pages.length, replayedVersions: checked,
    counts, recentJobs, unresolvedReviews: reviews, sourceComparison, pdfSamples, api: apiResult, samples, errors, gaps }, null, 2));
  if (errors.length) process.exitCode = 1;
} finally { await db.$disconnect(); }
