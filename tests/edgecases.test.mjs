import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { sources } from "../src/modules/ingestion/ingestion.config.ts";
import { parseDrafts } from "../src/modules/ingestion/adapters/sebi.adapter.ts";
import { parse360, parsePpfas, parsePpfasOffers } from "../src/modules/ingestion/adapters/amc/factsheets.ts";
import { parsePpfasAddenda } from "../src/modules/ingestion/adapters/amc/ppfas-addenda.ts";
import { amcKey, baseName, normalizePlan, parseMasterDetailed } from "../src/modules/ingestion/adapters/amfi.adapter.ts";
import { cleanTitle, matchDocument } from "../src/modules/ingestion/ingestion.matcher.ts";

const fixture = name => readFileSync(new URL("./fixtures/" + name, import.meta.url), "utf8");
const csv = fixture("amfi-master.csv");
const nav = fixture("amfi-nav.txt");

test("AMFI NAV parsing is header driven: 6 and 8 column feeds both join by code", () => {
  const six = "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date\n" +
    "119436;INF209K01VH8;-;Aditya Birla Sun Life Large & Mid Cap Fund;1094.76;03-Dec-2026\n" +
    "100033;INF209K01165;-;Aditya Birla Sun Life Large & Mid Cap Fund;973.89;03-Dec-2026";
  const { rows } = parseMasterDetailed(csv, six);
  const direct = rows.find(row => row.code === "119436");
  assert.ok(direct.lastNavDate);
  assert.equal(direct.planType, "Direct");
  assert.equal(direct.option, "Growth");
  assert.equal(rows.find(row => row.code === "100034").lastNavDate, null);
  assert.equal(parseMasterDetailed(csv, nav).rows.find(row => row.code === "119433").option, "IDCW");
});

test("AMFI parsing skips bad and duplicate rows instead of failing the whole sync", () => {
  const dirty = nav + "\n100033;INF209K01165;-;Duplicate;Regular Plan;GROWTH;1.0;03-Dec-2026\n100099;broken;row";
  const { rows, stats } = parseMasterDetailed(csv, dirty);
  assert.equal(stats.duplicateNavCodes, 1);
  assert.equal(stats.skippedNavRows, 1);
  assert.equal(rows.length, 5);
  const noPrice = nav.replace("973.89", "N.A.");
  assert.equal(parseMasterDetailed(csv, noPrice).rows.find(row => row.code === "100033").lastNavDate, null);
});

test("plan names reduce to a small vocabulary", () => {
  assert.deepEqual(normalizePlan("X Fund - Growth - Direct Plan"), { planType: "Direct", option: "Growth" });
  assert.deepEqual(normalizePlan("X Fund -Regular - IDCW"), { planType: "Regular", option: "IDCW" });
  assert.deepEqual(normalizePlan("X Fund Regular Plan Monthly IDCW Reinvestment"), { planType: "Regular", option: "IDCW Reinvestment" });
  assert.deepEqual(normalizePlan("X Fund Institutional Bonus"), { planType: "Institutional", option: "Bonus" });
});

test("a malformed SEBI row is skipped, abbreviated months are accepted", () => {
  const html = fixture("sebi-drafts.html");
  const row = '<tr><td>Sept 4, 2026</td><td><a href="/filings/mutual-funds/sep-2026/odd-fund_1.html">Odd Fund</a></td></tr>' +
    '<tr><td>garbage</td><td><a href="/filings/mutual-funds/sep-2026/bad-fund_2.html">Bad Fund</a></td></tr>';
  const drafts = parseDrafts(html.replace("</table>", row + "</table>"), sources.drafts);
  assert.ok(drafts.some(item => item.title === "Odd Fund" && item.date.toISOString().startsWith("2026-09-04")));
  assert.ok(!drafts.some(item => item.title === "Bad Fund"));
  assert.ok(drafts.some(item => item.title === "Axis Nifty Pharma Index Fund"));
});

test("PPFAS revised files stay in their edition and odd months do not abort the page", () => {
  const html = fixture("ppfas-factsheets.html");
  const link = html.match(/<a href="[^"]*factsheet-for-October-2026\.pdf[^>]*>[\s\S]*?<\/a>/)[0];
  const revised = link.replace(/factsheet-for-october-2026\.pdf/i, "factsheet-for-october-2026-revised.pdf");
  assert.notEqual(revised, link);
  const odd = link.replace(/for-october-2026/i, "for-sept-2026");
  const editions = parsePpfas(html + revised + odd, sources.ppfas);
  assert.equal(editions.filter(item => item.period.toISOString().startsWith("2026-10")).length, 2);
  assert.ok(editions.some(item => item.period.toISOString().startsWith("2026-09")));
  assert.ok(editions.every(item => item.variant === "consolidated"));
});

test("an unknown addendum target is returned for review instead of failing the listing", () => {
  const html = fixture("ppfas-addenda.html");
  const changed = html.replace(/addendaTo:\s*\[[^\]]*\]/, 'addendaTo: ["Factsheet"]');
  assert.notEqual(changed, html);
  const rows = parsePpfasAddenda(changed, sources.addenda);
  assert.ok(rows.some(row => row.targets.includes("FACTSHEET")));
});

test("draft titles lose filing boilerplate before they are matched or stored", () => {
  assert.equal(cleanTitle("Axis Nifty Pharma Index Fund - Draft Scheme Information Document"), "Axis Nifty Pharma Index Fund");
  assert.equal(cleanTitle("Draft SID: Axis Nifty Pharma Index Fund (Revised)"), "Axis Nifty Pharma Index Fund");
  const schemes = [{ id: "a", amcId: "axis", name: "Axis Nifty Pharma Index Fund", aliases: [] }];
  assert.deepEqual(matchDocument("Axis Nifty Pharma Index Fund - Draft SID", "axis", schemes), { status: "matched", schemeId: "a" });
});

test("a feed whose NAV dates all fail to parse is refused instead of deactivating everything", () => {
  const header = "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date\n";
  const body = Array.from({ length: 60 }, (_, index) => (100000 + index) + ";-;-;Fund " + index + ";10.5;2026/12/03").join("\n");
  const master = "AMC,Code,Scheme Name,Scheme Category,Scheme NAV Name\nX AMC,100000,Fund 0,Equity,Fund 0 Direct Growth";
  assert.throws(() => parseMasterDetailed(master, header + body), /NAV dates unusable/);
});

test("PPFAS offer headers: descriptive text is dropped and combined KIMs are split", () => {
  const html = '<div class="card"><div class="card-header">Parag Parikh Liquid Fund &amp; Parag Parikh Arbitrage Fund (An open ended scheme)</div>' +
    '<a href="/downloads/kim/combined.pdf">Combined [KIM]</a></div>' +
    '<div class="card"><div class="card-header">Parag Parikh Flexi Cap Fund</div><a href="/downloads/sid/flexi.pdf">SID [SID]</a></div>' +
    '<a href="/downloads/sai/sai.pdf">SAI [SAI]</a>';
  const offers = parsePpfasOffers(html, sources.offers);
  const combined = offers.find(item => item.type === "KIM");
  assert.deepEqual(combined.schemes, ["Parag Parikh Liquid Fund", "Parag Parikh Arbitrage Fund"]);
  assert.deepEqual(offers.find(item => item.type === "SID").schemes, ["Parag Parikh Flexi Cap Fund"]);
  assert.equal(offers.find(item => item.type === "SAI").schemes, undefined);
});

test("360 ONE periods padded with spaces (\" 07\") are still read", () => {
  const html = fixture("360-factsheets.html").replace('\\"month\\":\\"01\\"', '\\"month\\":\\" 7\\"');
  assert.ok(html.includes(' 7'));
  const editions = parse360(html, sources.one);
  assert.ok(editions.every(item => item.period.toISOString().startsWith("2026-07-01")));
});

test("real AMFI option vocabulary maps to the small set, including typos and unclaimed variants", () => {
  const option = text => normalizePlan("X", "", text).option;
  assert.equal(option("IDWC Option"), "IDCW");
  assert.equal(option("Cumulative"), "Growth");
  assert.equal(option("IDCWREINVESTMENT"), "IDCW Reinvestment");
  assert.equal(option("Payout"), "IDCW Payout");
  assert.equal(option("Unclaimed Amounts Plan - Redemption Beyond 3 years"), "Unclaimed Redemption");
  assert.equal(option("Monthly Payment Plan"), "IDCW Payout");
});

test("the SEBI listing reports when more records exist than the page shows", async () => {
  const { listingTotal } = await import("../src/modules/ingestion/adapters/sebi.adapter.ts");
  assert.deepEqual(listingTotal("<p>1 to 25 of 28 records</p>"), { shown: 25, total: 28 });
  assert.equal(listingTotal("<p>nothing</p>"), undefined);
});

test("alerts are delivered to a webhook, and refused for non-https targets", async () => {
  const { createServer } = await import("node:http");
  const { alert } = await import("../src/jobs/alerts.ts");
  const received = [];
  let status = 200;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => body += chunk).on("end", () => { received.push(JSON.parse(body)); res.statusCode = status; res.end("ok"); });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const target = "http://127.0.0.1:" + server.address().port + "/hook";
  const quiet = console.error; console.error = () => {};
  try {
    assert.equal(await alert({ event: "source_stale", job: "sebi-drafts" }, target), true);
    assert.equal(received[0].job, "sebi-drafts");
    assert.match(received[0].text, /source_stale/);
    status = 500;
    assert.equal(await alert({ event: "source_stale", job: "x" }, target), false, "a failing receiver is reported, not thrown");
    assert.equal(await alert({ event: "source_stale" }, "http://example.com/hook"), false, "remote http is refused");
    assert.equal(await alert({ event: "source_stale" }, undefined), false, "no target configured");
  } finally { console.error = quiet; server.close(); }
});

test("AMC keys collapse the legal-name variants seen in the real AMFI feed", () => {
  const cases = {
    "Mahindra Manulife Investment Management Pvt Ltd": "mahindra manulife", "Mahindra Manulife Mutual Fund": "mahindra manulife",
    "Nippon Life India Asset Management Limited": "nippon india", "Nippon India Mutual Fund": "nippon india",
    "PGIM India Asset Management Private Limite": "pgim india", "UTI Asset Mgmt. Co. Ltd.": "uti",
    "LIC Mutual Fund Asset Management Limited": "lic", "Franklin Templeton Asset Management (India) Private Limited": "franklin templeton",
    "Bank of India Investment Managers Private Limited": "bank of india", "Invesco Asset Management (India) Private Limited": "invesco",
    "Kotak Mahindra Mutual Fund": "kotak", "IIFL Mutual Fund": "360 one", "ICICI Prudential Mutual Fund": "icici prudential",
    "Aditya Birla Sun Life AMC Limited": "aditya birla sun life",
  };
  for (const [name, key] of Object.entries(cases)) assert.equal(amcKey(name), key, name);
});

test("scheme names ignore an '(erstwhile ...)' suffix, including unbalanced ones", () => {
  assert.equal(baseName("ICICI Prudential Large Cap Fund (erstwhile Bluechip Fund)"), "ICICI Prudential Large Cap Fund");
  assert.equal(baseName("Union ELSS Tax Saver Fund (Formerly Union Tax Saver (ELSS) Fund"), "Union ELSS Tax Saver Fund");
  assert.equal(baseName("Plain Fund (ELSS)"), "Plain Fund (ELSS)");
});
