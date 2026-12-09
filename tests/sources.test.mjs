import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { sources } from "../src/modules/ingestion/ingestion.config.ts";
import { parseDraftPdf, parseDrafts } from "../src/modules/ingestion/adapters/sebi.adapter.ts";
import { parse360, parsePpfas, parsePpfasOffers } from "../src/modules/ingestion/adapters/amc/factsheets.ts";
import { parseMaster } from "../src/modules/ingestion/adapters/amfi.adapter.ts";
import { parsePpfasAddenda } from "../src/modules/ingestion/adapters/amc/ppfas-addenda.ts";
import { isLinksOnly, officialUrl } from "../src/shared/http.ts";

const fixture = name => readFileSync(new URL("./fixtures/" + name, import.meta.url), "utf8");
test("PPFAS addenda preserve targets from recorded publisher records", () => {
  const html = fixture("ppfas-addenda.html");
  const rows = parsePpfasAddenda(html, sources.addenda);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0].targets, ["SID", "KIM", "SAI"]);
  assert.deepEqual(rows[1].targets, ["SAI"]);
  assert.equal(rows[1].published, "2026-06-30");
  assert.deepEqual(rows[2].targets, ["SAI", "SID", "KIM"]);
  assert.throws(() => parsePpfasAddenda(html.replace('"13/08/2026"', 'new Date()'), sources.addenda), /literal/);
});
test("SEBI listing and detail resolve official PDF URLs", () => {
  const drafts = parseDrafts(fixture("sebi-drafts.html"), sources.drafts);
  assert.equal(drafts[0].title, "Axis Nifty Pharma Index Fund");
  assert.match(parseDraftPdf(fixture("sebi-detail.html"), drafts[0].detailUrl), /^https:\/\/www\.sebi\.gov\.in\/sebi_data\/attachdocs\//);
  assert.throws(() => parseDrafts("<html>access denied</html>", sources.drafts));
});
test("AMC parsers preserve edition and variant and ignore portfolio links", () => {
  const ppfas = parsePpfas(fixture("ppfas-factsheets.html"), sources.ppfas);
  assert.equal(ppfas.length, 1);
  assert.equal(ppfas[0].period.toISOString().slice(0, 10), "2026-10-01");
  assert.match(ppfas[0].url, /\?20112026$/);
  assert.ok(isLinksOnly(new URL(ppfas[0].url)));
  const one = parse360(fixture("360-factsheets.html"), sources.one);
  assert.deepEqual(one.map(row => row.variant).sort(), ["fund", "regular"]);
  assert.throws(() => parse360("<html>new layout</html>", sources.one));
  const offers = parsePpfasOffers(fixture("ppfas-offers.html"), sources.offers);
  assert.ok(offers.some(row => row.type === "SAI" && !row.scheme));
  assert.ok(offers.some(row => row.type === "KIM" && row.scheme === "Parag Parikh Flexi Cap Fund"));
});
test("AMFI uses codes to join NAV and extracts joined ISINs", () => {
  const master = parseMaster(fixture("amfi-master.csv"), fixture("amfi-nav.txt"));
  assert.ok(master.find(row => row.code === "100033")?.lastNavDate);
  assert.deepEqual(master.find(row => row.code === "100034").isins, ["INF209K01157", "INF209K01CE5"]);
  assert.throws(() => parseMaster(fixture("amfi-master.csv"), "error page"));
});
test("official URL validation rejects unexpected hosts and protocols", () => {
  assert.throws(() => officialUrl("http://www.sebi.gov.in/"));
  assert.throws(() => officialUrl("https://www.sebi.gov.in@127.0.0.1/"));
  assert.throws(() => officialUrl("https://www.sebi.gov.in:444/"));
});
