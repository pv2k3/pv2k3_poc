import { createHash, randomUUID } from "node:crypto";
import { db, registryWrite, change, jobLease } from "../../config/database.ts";
import { decodePage, fetchSource, getPage } from "../../shared/http.ts";
import { sources } from "./ingestion.config.ts";
import { amcKey, baseName, normalizedName, parseMasterDetailed } from "./adapters/amfi.adapter.ts";
import { mergeAmcs, mergeSchemes } from "../registry/merge.ts";
import { listingTotal, parseDrafts, parseDraftPdf } from "./adapters/sebi.adapter.ts";
import { cleanTitle } from "./ingestion.matcher.ts";
import { parse360, parsePpfas, parsePpfasOffers } from "./adapters/amc/factsheets.ts";
import { matchDocument } from "./ingestion.matcher.ts";

import { parsePpfasAddenda } from "./adapters/amc/ppfas-addenda.ts";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const pdfSignature = Buffer.from("%PDF-");

/** Opens a review item. Returns true only when it is new, so a known open item does not inflate `failed` every run. */
export const reviewFingerprint = (reason: string, payload) => hash(JSON.stringify([reason, payload]));

export async function review(tx, reason: string, payload): Promise<boolean> {
  const fingerprint = reviewFingerprint(reason, payload);
  const { count } = await tx.reviewItem.createMany({ data: [{ fingerprint, reason, payload }], skipDuplicates: true });
  return count > 0;
}

/** Closes open review items once the condition that raised them is fixed, so the queue cleans itself. */
export function resolveReviews(tx, reason: string, match: Record<string, string>) {
  return tx.reviewItem.updateMany({
    where: { resolvedAt: null, reason, AND: Object.entries(match).map(([key, value]) => ({ payload: { path: [key], equals: value } })) },
    data: { resolvedAt: new Date() },
  });
}

const maxVersionsPerUrl = 50;

async function snapshot(tx, page) {
  const pageHash = hash(page.body);
  return tx.sourcePage.upsert({
    where: { url_hash: { url: page.url, hash: pageHash } }, update: {},
    create: { url: page.url, hash: pageHash, body: page.body }, select: { id: true },
  });
}

export async function storeDocument(tx, candidate, page, file?, sourcePageId?: string) {
  sourcePageId ||= (await snapshot(tx, page)).id;
  const { schemeIds = [], date, effectiveDate, url, source, naturalKey, ...fields } = candidate;
  const document = await tx.document.upsert({ where: { naturalKey }, update: {}, create: { naturalKey, ...fields } });
  const contentHash = file ? hash(file.body) : null;
  const revisionKey = contentHash || "link";
  const identity = { documentId: document.id, source, url, revisionKey };
  const existing = await tx.documentVersion.findUnique({ where: { documentId_source_url_revisionKey: identity } });
  if (file && !existing &&
      await tx.documentVersion.count({ where: { documentId: document.id, source, url } }) >= maxVersionsPerUrl) {
    // A PDF that changes on every fetch (embedded timestamp) must not create unbounded revisions.
    console.warn(JSON.stringify({ event: "version_cap_reached", documentId: document.id, url }));
    return;
  }
  const previous = file && await tx.documentVersion.findFirst({
    where: { documentId: document.id, source, url }, orderBy: [{ lastObservedAt: "desc" }, { id: "desc" }],
    select: { id: true, lastObservedAt: true },
  });
  const observedAt = previous && existing?.id === previous.id ? previous.lastObservedAt :
    new Date(Math.max(Date.now(), previous ? +previous.lastObservedAt + 1 : 0));
  const verified = file ? { lastVerifiedAt: new Date(), lastCheckedAt: new Date(), lastHashedAt: new Date(), lastObservedAt: observedAt, health: file.url === url ? "OK" : "MOVED",
    resolvedUrl: file.url, failureCount: 0, etag: file.headers?.etag || null, lastModified: file.headers?.["last-modified"] || null } : {};
  const version = await tx.documentVersion.upsert({
    where: { documentId_source_url_revisionKey: identity },
    update: { ...verified, documentDate: date, effectiveDate },
    create: { ...identity, ...verified, contentHash, documentDate: date, effectiveDate, sourcePageId },
  });
  const coverage = await tx.documentScheme.createMany({
    data: schemeIds.map(schemeId => ({ schemeId, documentId: document.id, evidence: page.url })),
    skipDuplicates: true,
  });
  if (!existing || coverage.count || (file && (existing.health !== version.health || existing.id !== previous?.id))) {
    await change(tx, "document", document.id, { schemeIds, type: document.type });
  }
}

async function amc(tx, key: string, name: string) {
  return tx.amc.upsert({ where: { sourceKey: key }, update: {}, create: { sourceKey: key, name } });
}

export async function syncMaster() {
  if (process.env.ENABLE_AMFI !== "true") throw new Error("Live AMFI master sync requires ENABLE_AMFI=true");
  const [csv, nav] = await Promise.all([getPage(sources.csv), getPage(sources.nav)]);
  const { rows, stats } = parseMasterDetailed(decodePage(csv), decodePage(nav));
  console.log(JSON.stringify({ event: "amfi_feed_parsed", rows: rows.length, ...stats }));
  return applyMaster(rows);
}

const day = 86400000;

export async function applyMaster(rows) {
  return registryWrite(async tx => {
    const previous = await tx.externalIdentifier.count({ where: { system: "AMFI_CODE" } });
    if (previous > 100 && rows.length < previous * 0.8 && process.env.AMFI_ALLOW_SHRINK !== "true") {
      // A reviewed, deliberate purge can be let through with AMFI_ALLOW_SHRINK=true for one run.
      throw new Error("AMFI master shrank unexpectedly");
    }
    // Recency is judged against the feed's own newest NAV date: a stale feed, clock skew or a
    // publisher outage then cannot flip every scheme to inactive.
    let newest = 0;
    for (const row of rows) if (row.lastNavDate && +row.lastNavDate > newest) newest = +row.lastNavDate;
    if (newest && newest < Date.now() - 10 * day) {
      console.warn(JSON.stringify({ event: "amfi_feed_stale", newestNav: new Date(newest).toISOString() }));
    }
    const reference = newest || Date.now();
    // The same AMC can exist under two keys (a seeded short key and an AMFI legal-name key). Fold such duplicates
    // together first, keeping the record that already owns the canonical key, or else the one with most schemes.
    const existing = await tx.amc.findMany();
    const counts = new Map((await tx.scheme.groupBy({ by: ["amcId"], _count: { _all: true } })).map(row => [row.amcId, row._count._all]));
    const canonical = new Map();
    for (const row of existing) canonical.set(amcKey(row.sourceKey), [...(canonical.get(amcKey(row.sourceKey)) || []), row]);
    for (const [key, same] of canonical) {
      if (same.length < 2) continue;
      same.sort((left, right) => (right.sourceKey === key) - (left.sourceKey === key) || (counts.get(right.id) || 0) - (counts.get(left.id) || 0) || (left.id < right.id ? -1 : 1));
      for (const duplicate of same.slice(1)) {
        await mergeAmcs(tx, duplicate.id, same[0].id);
        console.log(JSON.stringify({ event: "amc_duplicate_merged", kept: same[0].sourceKey, merged: duplicate.sourceKey }));
      }
      canonical.set(key, [same[0]]);
    }
    const amcs = new Map();
    for (const [key, [row]] of canonical) { amcs.set(row.sourceKey, row); amcs.set(key, row); }
    // Reviewed aliases (rebrands, acquisitions) route a renamed AMC onto the existing record.
    const amcById = new Map([...amcs.values()].map(row => [row.id, row]));
    for (const alias of await tx.amcAlias.findMany()) {
      const target = amcById.get(alias.amcId);
      if (target && !amcs.has(amcKey(alias.name))) amcs.set(amcKey(alias.name), target);
    }
    const schemes = await tx.scheme.findMany();
    const identities = new Map((await tx.externalIdentifier.findMany({
      include: { plan: true },
    })).map(row => [row.system + ":" + row.value, row.plan]));
    const byId = new Map(schemes.map(row => [row.id, row]));
    const byName = new Map();
    const groups = new Map();
    const segregatedGroups = new Map();
    const newSchemes = [], newAmcs = [], newPlans = [], newIds = [], newStatuses = [], changes = [];
    const navIds: string[] = [], navDates: string[] = [];
    let failures = 0;
    // Every review this run raised or re-confirmed. Open AMFI reviews outside this set no longer apply and are closed below.
    const stillRaised = new Set<string>();
    const flag = async (reason: string, payload) => {
      stillRaised.add(reviewFingerprint(reason, payload));
      if (await review(tx, reason, payload)) failures++;
    };
    // "X Fund (erstwhile Y Fund)" is the same scheme as an earlier "X Fund", so names are compared without that suffix.
    const nameKey = (amcId: string, name: string) => amcId + ":" + normalizedName(baseName(name));
    for (const row of schemes) {
      const key = nameKey(row.amcId, row.name);
      byName.set(key, [...(byName.get(key) || []), row]);
    }
    const newAliases = [];
    for (const row of rows) {
      let fund = amcs.get(row.key);
      if (!fund) {
        fund = { id: randomUUID(), sourceKey: row.key, name: row.amc };
        amcs.set(row.key, fund);
        newAmcs.push(fund);
        changes.push({ kind: "amc", entityId: fund.id, data: {} });
      }
      // AMFI lists segregated portfolios under one parent-style scheme name, so they group like any scheme,
      // but are only stored once their parent scheme is known.
      const segregated = /\bsegregated portfolios?\b|\bside[- ]?pocket\b/i.test(row.planName + " " + row.name);
      const key = nameKey(fund.id, row.name);
      const target = segregated ? segregatedGroups : groups;
      const group = target.get(key) || { fund, rows: [], segregated };
      group.rows.push(row);
      target.set(key, group);
    }
    await tx.amc.createMany({ data: newAmcs });
    const claimedSchemes = new Set();
    // Ordinary schemes first, so a parent created in this same run can be found by its segregated children.
    for (const [key, group] of [...groups, ...segregatedGroups]) {
      const { fund, rows: variants } = group;
      const first = variants[0];
      let parent;
      if (group.segregated) {
        const parentName = normalizedName(first.name.replace(/\s*[-–]?\s*\([^)]*segregated[^)]*\)?\s*$/i, "")
          .replace(/\s*[-–]?\s*segregated portfolio.*$/i, ""));
        parent = [...(byName.get(fund.id + ":" + parentName) || []),
          ...newSchemes.filter(item => item.amcId === fund.id && normalizedName(item.name) === parentName)][0];
        if (!parent || parentName === normalizedName(first.name)) {
          await flag("segregated_parent_required", { name: first.name, amc: fund.name, plans: variants.length });
          continue;
        }
      }
      const matches = new Set(variants.flatMap(row => {
        const plan = identities.get("AMFI_CODE:" + row.code);
        return plan ? [plan.schemeId] : [];
      }));
      let nameMatches = byName.get(key) || [];
      // A placeholder (seed or draft) that duplicates the scheme AMFI already identified is folded into it.
      if (matches.size === 1 && nameMatches.length) {
        const keep = byId.get([...matches][0]);
        for (const other of nameMatches.filter(item => item.id !== keep?.id && item.amcId === fund.id)) {
          if (!keep || keep.amcId !== fund.id || await tx.plan.count({ where: { schemeId: other.id } })) continue;
          await mergeSchemes(tx, other.id, keep.id);
          byId.delete(other.id);
          nameMatches = nameMatches.filter(item => item.id !== other.id);
          byName.set(key, nameMatches.length ? nameMatches : [keep]);
          console.log(JSON.stringify({ event: "scheme_duplicate_merged", kept: keep.name, merged: other.name }));
        }
      }
      let scheme = matches.size === 1 ? byId.get([...matches][0]) : nameMatches[0];
      if (matches.size > 1 || nameMatches.length > 1 || (scheme && scheme.amcId !== fund.id) ||
          (matches.size && nameMatches.length && nameMatches[0].id !== scheme?.id)) {
        await flag("amfi_identity_conflict", { name: first.name, amc: fund.name, ids: [...matches] });
        continue;
      }
      if (new Set(variants.map(row => row.category)).size > 1) {
        await flag("amfi_category_disagreement", { name: first.name, amc: fund.name, categories: [...new Set(variants.map(row => row.category))] });
      }
      const dated = variants.filter(row => row.lastNavDate);
      const recent = dated.some(row => +row.lastNavDate >= reference - 30 * day);
      const status = recent ? "ACTIVE" : "INACTIVE";
      if (!scheme) {
        // A scheme launched in the last 60 days with no NAV yet is a new fund awaiting its first price, not a dead one.
        const awaiting = !dated.length && first.launchDate && +first.launchDate >= Date.now() - 60 * day;
        const initial = awaiting ? "NFO_OPEN" : status;
        scheme = { id: randomUUID(), name: first.name, amcId: fund.id, status: initial, category: first.category,
          ...(awaiting ? { nfoOpen: first.launchDate } : {}), ...(parent ? { parentId: parent.id } : {}) };
        newSchemes.push(scheme);
        if (baseName(first.name) !== first.name) newAliases.push({ schemeId: scheme.id, name: baseName(first.name), evidence: sources.csv });
        newStatuses.push({ schemeId: scheme.id, current: initial, evidenceUrl: sources.csv, effectiveOn: new Date() });
        changes.push({ kind: "scheme", entityId: scheme.id, data: {} });
      } else {
        if (claimedSchemes.has(scheme.id)) {
          await flag("amfi_scheme_split_required", { schemeId: scheme.id, name: first.name, codes: variants.map(row => row.code) });
          continue;
        }
        claimedSchemes.add(scheme.id);
        const update: any = {};
        if (scheme.name !== first.name) {
          await tx.schemeAlias.upsert({ where: { schemeId_name: { schemeId: scheme.id, name: scheme.name } },
            create: { schemeId: scheme.id, name: scheme.name, evidence: sources.csv }, update: {} });
          update.name = first.name;
        }
        if (baseName(first.name) !== first.name) newAliases.push({ schemeId: scheme.id, name: baseName(first.name), evidence: sources.csv });
        if (scheme.category !== first.category) {
          await tx.attributeHistory.create({ data: { schemeId: scheme.id, field: "category", previous: scheme.category,
            current: first.category, evidenceUrl: sources.csv, effectiveOn: new Date() } });
          update.category = first.category;
        }
        if (recent && ["INACTIVE", "DRAFT_FILED", "WITHDRAWN", "NFO_OPEN", "NFO_CLOSED"].includes(scheme.status)) {
          update.status = "ACTIVE";
          newStatuses.push({ schemeId: scheme.id, previous: scheme.status, current: "ACTIVE", evidenceUrl: sources.nav, effectiveOn: new Date() });
        } else if (!recent && dated.length && scheme.status === "ACTIVE") {
          // Every plan has a published NAV date and none is within 30 days: the scheme has gone quiet.
          update.status = "INACTIVE";
          newStatuses.push({ schemeId: scheme.id, previous: "ACTIVE", current: "INACTIVE", evidenceUrl: sources.nav, effectiveOn: new Date() });
        }
        if (parent && scheme.parentId !== parent.id) update.parentId = parent.id;
        if (Object.keys(update).length) {
          await tx.scheme.update({ where: { id: scheme.id }, data: update });
          changes.push({ kind: "scheme", entityId: scheme.id, data: update });
        }
      }
      for (const row of variants) {
        const code = "AMFI_CODE:" + row.code;
        let plan = identities.get(code);
        const fields = { name: row.planName, planType: row.planType || null, option: row.option || null, lastNavDate: row.lastNavDate || null };
        if (!plan) {
          plan = { id: randomUUID(), schemeId: scheme.id, ...fields };
          newPlans.push(plan);
          newIds.push({ system: "AMFI_CODE", value: row.code, planId: plan.id });
          changes.push({ kind: "plan", entityId: plan.id, data: { schemeId: scheme.id } });
        } else if (plan.schemeId !== scheme.id) {
          await flag("amfi_plan_moved", { code: row.code, from: plan.schemeId, to: scheme.id, name: row.planName });
          continue;
        } else {
          const updated = { name: fields.name, planType: fields.planType || plan.planType,
            option: fields.option || plan.option, active: true };
          if (Object.keys(updated).some(field => String(plan[field]) !== String(updated[field]))) {
            await tx.plan.update({ where: { id: plan.id }, data: updated });
            changes.push({ kind: "plan", entityId: plan.id, data: { schemeId: scheme.id } });
          }
          // The NAV date moves every day. It is written in bulk and is not a change-feed event.
          if (fields.lastNavDate && +fields.lastNavDate !== +(plan.lastNavDate || 0)) {
            navIds.push(plan.id);
            navDates.push(fields.lastNavDate.toISOString().slice(0, 10));
          }
        }
        for (const value of new Set(row.isins)) {
          const key = "ISIN:" + value;
          if (!identities.has(key)) {
            identities.set(key, plan);
            newIds.push({ system: "ISIN", value, planId: plan.id });
          } else if (identities.get(key).id !== plan.id) {
            await flag("amfi_isin_conflict", { code: row.code, value });
          }
        }
      }
    }
    for (const [model, list] of [[tx.scheme,newSchemes], [tx.plan,newPlans], [tx.externalIdentifier,newIds],
      [tx.statusHistory,newStatuses], [tx.changeLog,changes]]) {
      for (let i = 0; i < list.length; i += 1000) await model.createMany({ data: list.slice(i, i + 1000) });
    }
    // Aliases reference schemes, so they are written after the schemes exist.
    for (let i = 0; i < newAliases.length; i += 1000) {
      await tx.schemeAlias.createMany({ data: newAliases.slice(i, i + 1000), skipDuplicates: true });
    }
    for (let i = 0; i < navIds.length; i += 2000) {
      await tx.$executeRaw`UPDATE "Plan" p SET "lastNavDate"=v.d FROM
        (SELECT unnest(${navIds.slice(i, i + 2000)}::uuid[]) AS id, unnest(${navDates.slice(i, i + 2000)}::date[]) AS d) v
        WHERE p.id=v.id`;
    }
    // Plans that left the AMFI feed entirely are marked inactive. They reactivate if the code returns.
    // Codes skipped above (conflicts, review items) still count as present.
    const present = [...new Set(rows.map(row => String(row.code)))];
    await tx.$executeRaw`UPDATE "Plan" p SET active=false WHERE p.active
      AND EXISTS (SELECT 1 FROM "ExternalIdentifier" e WHERE e."planId"=p.id AND e.system='AMFI_CODE')
      AND NOT EXISTS (SELECT 1 FROM "ExternalIdentifier" e WHERE e."planId"=p.id AND e.system='AMFI_CODE'
        AND e.value = ANY(${present}::text[]))`;
    await tx.reviewItem.updateMany({ where: { resolvedAt: null, fingerprint: { notIn: [...stillRaised] },
      reason: { in: ["segregated_parent_required", "amfi_identity_conflict", "amfi_scheme_split_required",
        "amfi_category_disagreement", "amfi_plan_moved", "amfi_isin_conflict"] } }, data: { resolvedAt: new Date() } });
    return { found: rows.length, failed: failures };
  });
}

const amcNames = { ppfas: "PPFAS Mutual Fund", "360 one": "360 ONE Mutual Fund" };
export async function factsheets(key: "ppfas" | "360 one") {
  const page = await getPage(key === "ppfas" ? sources.ppfas : sources.one);
  const editions = (key === "ppfas" ? parsePpfas : parse360)(decodePage(page), page.url);
  editions.sort((left, right) => +right.period - +left.period);
  return registryWrite(async tx => {
    const fund = await amc(tx, key, amcNames[key]);
    const evidence = await snapshot(tx, page);
    for (const item of editions) {
      await storeDocument(tx, { ...item, amcId: fund.id, type: "FACTSHEET", source: "AMC",
        naturalKey: JSON.stringify([key, "FACTSHEET", item.period, item.variant]) }, page, undefined, evidence.id);
    }
    return { found: editions.length, failed: 0 };
  });
}

export async function ppfasOffers() {
  const page = await getPage(sources.offers);
  const offers = parsePpfasOffers(decodePage(page), page.url);
  return registryWrite(async tx => {
    const fund = await amc(tx, "ppfas", amcNames.ppfas);
    let failed = 0;
    const evidence = await snapshot(tx, page);
    const schemes = (await tx.scheme.findMany({ where: { amcId: fund.id }, include: { aliases: true } }))
      .map(scheme => ({ ...scheme, aliases: scheme.aliases.map(alias => alias.name) }));
    for (const offer of offers) {
      const { scheme, type, url } = offer;
      // A combined KIM lists several schemes; it is linked only when every one of them matches.
      const matches = (offer.schemes || []).map(label => matchDocument(label, fund.id, schemes));
      const match = matches.find(item => item.status !== "matched") || matches[0];
      if (scheme && match.status !== "matched") {
        const naturalKey = JSON.stringify([fund.id, type, "pending", normalizedName(scheme)]);
        await storeDocument(tx, { type, url, amcId: fund.id, source: "AMC", naturalKey }, page, undefined, evidence.id);
        const pending = await tx.document.findUniqueOrThrow({ where: { naturalKey }, select: { id: true } });
        if (await review(tx, "offer_match_required", { type, scheme, url, documentId: pending.id, candidates: match.candidateIds })) failed++;
        continue;
      }
      const schemeIds = [...new Set(matches.map(item => item.status === "matched" ? item.schemeId : ""))].filter(Boolean).sort();
      await storeDocument(tx, { type, url, amcId: fund.id, source: "AMC", schemeIds,
        naturalKey: JSON.stringify([fund.id, type, ...schemeIds]) }, page, undefined, evidence.id);
      // The scheme now matches (an alias or AMFI sync caught up), so earlier review items are obsolete.
      await resolveReviews(tx, "offer_match_required", { type, url });
    }
    return { found: offers.length, failed };
  });
}

export async function ppfasAddenda() {
  const page = await getPage(sources.addenda);
  const notices = parsePpfasAddenda(decodePage(page), page.url);
  return registryWrite(async tx => {
    const fund = await amc(tx, "ppfas", amcNames.ppfas);
    const bases = await tx.document.findMany({ where: { amcId: fund.id, type: "SAI", draft: false }, select: { id: true } });
    const evidence = await snapshot(tx, page);
    let pending = 0;
    for (const notice of notices) {
      if (notice.targets.length !== 1 || notice.targets[0] !== "SAI" || bases.length !== 1) {
        if (await review(tx, "addendum_coverage_required", { ...notice, amcId: fund.id, evidenceUrl: page.url })) pending++;
        continue;
      }
      const locator = new URL(notice.url).pathname;
      await storeDocument(tx, { naturalKey: JSON.stringify([fund.id, "ADDENDUM", bases[0].id, locator]),
        amcId: fund.id, type: "ADDENDUM", source: "AMC", title: notice.title, baseId: bases[0].id,
        url: notice.url, date: new Date(notice.published), effectiveDate: new Date(notice.published) }, page, undefined, evidence.id);
      await resolveReviews(tx, "addendum_coverage_required", { url: notice.url });
    }
    return { found: notices.length, failed: pending };
  });
}

export async function sebiDrafts() {
  const page = await getPage(sources.drafts);
  const drafts = parseDrafts(decodePage(page), page.url);
  const funds = await db.amc.findMany({ include: { aliases: true } });
  let failed = 0;
  // Only the first listing page is read. Say so loudly when SEBI reports more records than the page holds.
  const count = listingTotal(decodePage(page));
  if (count && count.total > count.shown) {
    console.warn(JSON.stringify({ event: "sebi_listing_truncated", shown: count.shown, total: count.total }));
    const incomplete = await registryWrite(tx => review(tx, "sebi_listing_incomplete", { shown: count.shown, total: count.total }));
    if (incomplete) failed++;
  }
  for (const draft of drafts) {
    try {
      const detail = await getPage(draft.detailUrl);
      const url = parseDraftPdf(decodePage(detail), detail.url);
      const title = normalizedName(draft.title);
      const candidates = funds.map(fund => ({ fund, length: Math.max(0, ...[fund.sourceKey, ...fund.aliases.map(alias => amcKey(alias.name))]
        .filter(prefix => prefix.length >= 3 && title.startsWith(prefix + " ")).map(prefix => prefix.length)) }))
        .filter(row => row.length).sort((left, right) => right.length - left.length);
      const reviewReason = await registryWrite(async tx => {
        if (!candidates.length || candidates[0].length === candidates[1]?.length || /\b(?:series|fmp|fixed maturity)\b/i.test(draft.title)) {
          await review(tx, "draft_identity_required", { ...draft, date: draft.date.toISOString(), url });
          return "draft_identity_required";
        }
        const fund = candidates[0].fund;
        const matches = await tx.scheme.findMany({ where: { amcId: fund.id }, include: { aliases: true } });
        const match = matchDocument(draft.title, fund.id, matches.map(scheme => ({ ...scheme, aliases: scheme.aliases.map(alias => alias.name) })));
        if (match.status === "review" && match.reason === "ambiguous") {
          await review(tx, "draft_identity_ambiguous", { url, title: draft.title, candidates: match.candidateIds });
          return "draft_identity_ambiguous";
        }
        let schemeId = match.status === "matched" ? match.schemeId : undefined;
        if (!schemeId) {
          const scheme = await tx.scheme.create({ data: { name: cleanTitle(draft.title), amcId: fund.id, status: "DRAFT_FILED",
            statusHistory: { create: { current: "DRAFT_FILED", evidenceUrl: detail.url, effectiveOn: draft.date } } } });
          schemeId = scheme.id;
          await change(tx, "scheme", schemeId);
        }
        const draftKey = JSON.stringify(["SEBI", "DRAFT", draft.detailUrl]);
        await storeDocument(tx, { naturalKey: draftKey, amcId: fund.id, type: "SID", date: draft.date,
          draft: true, source: "SEBI", url, schemeIds: [schemeId] }, detail);
        await supersedeDrafts(tx, schemeId, draftKey, draft.date);
        await tx.reviewItem.updateMany({
          where: {
            resolvedAt: null,
            reason: "draft_identity_required",
            payload: { path: ["detailUrl"], equals: draft.detailUrl },
          },
          data: { resolvedAt: new Date() },
        });
      });
      if (reviewReason) {
        failed++;
        console.log(JSON.stringify({ event: "draft_review_required", source: "SEBI", url: draft.detailUrl, reason: reviewReason }));
      }
    } catch (error) {
      failed++;
      console.error(JSON.stringify({ source: "SEBI", url: draft.detailUrl, error: String(error) }));
    }
  }
  // A draft we stored weeks ago that no longer appears in the listing was finalised, withdrawn or removed.
  const listed = new Set(drafts.map(draft => JSON.stringify(["SEBI", "DRAFT", draft.detailUrl])));
  const stored = await db.document.findMany({ where: { draft: true, naturalKey: { startsWith: '["SEBI","DRAFT",' },
    versions: { some: { firstSeenAt: { lt: new Date(Date.now() - 14 * 86400000) } } } }, select: { id: true, naturalKey: true } });
  const missing = stored.filter(document => !listed.has(document.naturalKey));
  if (missing.length) {
    await registryWrite(async tx => {
      for (const document of missing) await review(tx, "draft_missing_from_listing", { documentId: document.id });
    });
  }
  return { found: drafts.length, failed };
}

/** A re-filed draft replaces the earlier one: older drafts of the same scheme are marked superseded, never deleted. */
export async function supersedeDrafts(tx, schemeId: string, keepKey: string, filedOn: Date) {
  await tx.document.updateMany({ where: { naturalKey: keepKey, variant: "superseded" }, data: { variant: null } });
  return tx.document.updateMany({ where: { draft: true, schemes: { some: { schemeId } }, naturalKey: { not: keepKey },
    OR: [{ variant: null }, { variant: { not: "superseded" } }], versions: { every: { documentDate: { lt: filedOn } } } },
  data: { variant: "superseded" } });
}

export async function dueLinkIds(weekly: boolean, limit = 100) {
  const rows = await db.$queryRaw<{ id: string }[]>`
    WITH latest AS (
      SELECT DISTINCT ON (v."documentId", v.source, v.url)
        v.id, v."documentId", v.health, v."lastCheckedAt", v."lastVerifiedAt"
      FROM "DocumentVersion" v
      WHERE v.url NOT LIKE 'https://amc.ppfas.com/%'
      ORDER BY v."documentId", v.source, v.url, v."lastObservedAt" DESC, v.id DESC
    )
    SELECT v.id FROM latest v
    JOIN "Document" d ON d.id=v."documentId"
    WHERE (v.health <> 'BROKEN' OR ${weekly})
      AND coalesce(v."lastCheckedAt", v."lastVerifiedAt", '-infinity') <
        (now() AT TIME ZONE 'UTC') - CASE WHEN ${weekly} THEN interval '7 days' ELSE interval '20 hours' END
      AND (${weekly} OR
        (d.type='FACTSHEET' AND d.period >= current_date - 70)
        OR (d.type='SAI' AND EXISTS (SELECT 1 FROM "Scheme" s WHERE s."amcId"=d."amcId" AND s.status='ACTIVE'))
        OR EXISTS (SELECT 1 FROM "DocumentScheme" ds JOIN "Scheme" s ON s.id=ds."schemeId"
          WHERE ds."documentId"=d.id AND (s.status='ACTIVE' OR (d.draft AND s.status='DRAFT_FILED'))))
    ORDER BY coalesce(v."lastCheckedAt", v."lastVerifiedAt") ASC NULLS FIRST, v.id
    LIMIT ${limit}
  `;
  return rows.map(row => row.id);
}

export async function verifyLinks(weekly = false) {
  const batchSize = 40;
  const ids = await dueLinkIds(weekly, batchSize);
  const records = await db.documentVersion.findMany({
    where: { id: { in: ids } }, include: { document: true, sourcePage: { select: { id: true, url: true } } },
  });
  let failed = 0;
  for (const record of records) {
    jobLease.getStore()?.throwIfAborted();
    const checkedAt = new Date();
    try {
      const force = weekly || !record.contentHash || !record.lastHashedAt ||
        +record.lastHashedAt < Date.now() - 7 * 86400000;
      const file = await fetchSource(record.url, {
        force, validators: { etag: record.etag || undefined, lastModified: record.lastModified || undefined,
          url: record.resolvedUrl || record.url },
      });
      if (file.status === 304 && !force && record.contentHash) {
        const health = file.url === record.url ? "OK" : "MOVED";
        await registryWrite(async tx => {
          await tx.documentVersion.updateMany({ where: { documentId: record.documentId, source: record.source, url: record.url },
            data: { lastVerifiedAt: checkedAt, lastCheckedAt: checkedAt, failureCount: 0, health, resolvedUrl: file.url } });
          if (health !== record.health) await change(tx, "document", record.documentId, { health });
          if (record.health === "BROKEN") await resolveReviews(tx, "rediscover_broken_link", { documentId: record.documentId });
        });
        continue;
      }
      if (file.status !== 200 || !file.body.subarray(0, 5).equals(pdfSignature)) {
        throw new Error("Invalid PDF response " + file.status + " for " + record.url);
      }
      const doc = record.document;
      await registryWrite(async tx => {
        const health = file.url === record.url ? "OK" : "MOVED";
        await tx.documentVersion.updateMany({ where: { documentId: record.documentId, source: record.source, url: record.url },
          data: { lastCheckedAt: checkedAt, failureCount: 0, health, resolvedUrl: file.url } });
        await storeDocument(tx, { naturalKey: doc.naturalKey, amcId: doc.amcId, type: doc.type, draft: doc.draft,
          url: record.url, source: record.source, date: record.documentDate, effectiveDate: record.effectiveDate,
        }, record.sourcePage, file, record.sourcePage.id);
        if (health !== record.health) await change(tx, "document", record.documentId, { health });
        if (record.health === "BROKEN") await resolveReviews(tx, "rediscover_broken_link", { documentId: record.documentId });
      });
    } catch (error) {
      jobLease.getStore()?.throwIfAborted();
      failed++;
      console.error(JSON.stringify({ event: "document_link_check_failed", documentId: record.documentId,
        source: record.source, url: record.url, error: String(error) }));
      const message = String(error);
      // 403/429 and our own back-off mean the publisher is throttling us, not that the document is gone.
      const throttled = /Invalid PDF response (?:403|429)\b|temporarily blocked|HTTP 429/.test(message);
      // A wrong body or 404/410 is conclusive after 3 checks. DNS, TLS, 5xx and timeouts need a longer streak (7)
      // so that a dead host still ends up BROKEN instead of staying SUSPECT forever.
      const permanent = /Invalid PDF response (?:200|404|410)\b/.test(message);
      await registryWrite(async tx => {
        const failureCount = throttled ? record.failureCount : record.failureCount + 1;
        const health = throttled ? record.health : failureCount >= (permanent ? 3 : 7) ? "BROKEN" : "SUSPECT";
        await tx.documentVersion.updateMany({ where: { documentId: record.documentId, source: record.source, url: record.url },
          data: { failureCount, health, lastCheckedAt: checkedAt } });
        if (health !== record.health) await change(tx, "document", record.documentId, { health });
        if (health === "BROKEN") {
          await review(tx, "rediscover_broken_link", { url: record.url, documentId: record.documentId });
          console.error(JSON.stringify({ event: "document_link_broken", documentId: record.documentId, source: record.source }));
        }
      });
    }
  }
  return { found: records.length, failed, continuation: ids.length === batchSize };
}
