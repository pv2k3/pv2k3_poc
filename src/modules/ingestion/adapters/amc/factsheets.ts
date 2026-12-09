import { load } from "cheerio";
import { officialUrl } from "../../../../shared/http.ts";
const months = "January February March April May June July August September October November December".split(" ");

export function parsePpfas(html: string, base: string) {
  const $ = load(html);
  const editions = [];
  for (const link of $("a[download][href]").toArray()) {
    if ($(link).text().replace(/\s+/g, " ").trim() !== "Download Factsheet") continue;
    const url = officialUrl($(link).attr("href"), base);
    // Revised files (".-v2", "-revised") stay in the same edition so the new link becomes a new version.
    const match = /ppfas-mf-factsheet-for-([a-z]+)-(\d{4})(?:[-_][a-z0-9]+)*\.pdf$/i.exec(url.pathname);
    if (!match) continue;
    // Accept full names and abbreviations ("sept", "sep"). An unknown month is skipped, not fatal.
    const wanted = match[1].toLowerCase().slice(0, 3);
    const month = months.findIndex(name => name.toLowerCase().startsWith(wanted));
    if (month < 0) { console.warn(JSON.stringify({ event: "ppfas_factsheet_month_unknown", url: url.href })); continue; }
    editions.push({ url: url.href, period: new Date(Date.UTC(Number(match[2]), month, 1)), variant: "consolidated" });
  }
  if (!editions.length) throw new Error("PPFAS factsheet layout yielded no editions");
  return editions;
}

function jsonObjectAfter(input: string, key: string) {
  const match = new RegExp('"' + key + '"\\s*:\\s*(\\{)').exec(input);
  if (!match) return;
  const start = match.index + match[0].lastIndexOf("{");
  let depth = 0;
  let quoted = false;
  for (let i = start; i < input.length; i++) {
    const char = input[i];
    if (quoted && char === "\\") i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === "{") depth++;
    else if (!quoted && char === "}" && --depth === 0) return JSON.parse(input.slice(start, i + 1));
  }
}

export function parse360(html: string, base: string) {
  const $ = load(html);
  let section;
  for (const script of $("script").toArray()) {
    const content = $(script).text();
    if (!content.includes("factSheets")) continue;
    const strings = [...content.matchAll(/"(?:[^"\\]|\\.)*"/g)];
    for (const [literal] of strings) {
      if (!literal.includes("factSheets") || !literal.includes("yearlyData")) continue;
      const payload = JSON.parse(literal);
      section = jsonObjectAfter(payload, "factSheets");
      if (section) break;
    }
    if (section) break;
  }
  if (!section) section = jsonObjectAfter(html, "factSheets");
  const editions = [];
  for (const year of section?.yearlyData || []) {
    for (const month of year.monthlyData || []) {
      // The publisher pads some values (" 07"), so compare trimmed strings.
      const yearText = String(year.year).trim(), monthText = String(month.month).trim().padStart(2, "0");
      if (!/^20\d{2}$/.test(yearText) || !/^(0[1-9]|1[0-2])$/.test(monthText)) {
        console.warn(JSON.stringify({ event: "360_period_skipped", year: year.year, month: month.month }));
        continue;
      }
      for (const group of month.documentGroups || []) {
        const variant = /regular/i.test(group.title) ? "regular" : /fund/i.test(group.title) ? "fund" : group.title;
        for (const [index, doc] of (group.documents || []).entries()) {
          const url = officialUrl(doc.fileUrl, base);
          if (url.hostname !== "x-docket.360.one" || !/\.pdf$/i.test(url.pathname)) {
            console.warn(JSON.stringify({ event: "360_document_skipped", url: url.href }));
            continue;
          }
          // The position, not the file name, distinguishes extra files: a renamed file must not create a duplicate edition.
          editions.push({ url: url.href, period: new Date(Date.UTC(+yearText, +monthText - 1, 1)),
            variant: index ? variant + "-" + (index + 1) : variant });
        }
      }
    }
  }
  if (!editions.length) throw new Error("360 ONE factsheet layout yielded no editions");
  return editions;
}

export function parsePpfasOffers(html: string, base: string) {
  const $ = load(html);
  const offers = [];
  for (const link of $("a[href]").toArray()) {
    const type = /\[(SID|KIM|SAI)\]\s*$/.exec($(link).text().trim())?.[1];
    if (!type) continue;
    const url = officialUrl($(link).attr("href"), base);
    if (!/\.pdf$/i.test(url.pathname)) continue;
    const label = type === "SAI" ? undefined : $(link).closest(".card").children(".card-header").text().replace(/\s+/g, " ").trim();
    if (type !== "SAI" && !label) throw new Error("PPFAS offer scheme label missing");
    // Descriptive text after the name ("(An open ended ...)") is dropped; "A & B" / "A and B" headers are split.
    const scheme = label?.replace(/\s*\(.*$/, "").trim();
    const parts = scheme?.split(/\s*(?:&|\band\b|,)\s*/i).map(part => part.trim()).filter(Boolean) || [];
    const schemes = scheme ? (parts.length > 1 && parts.every(part => part.length >= 8) ? parts : [scheme]) : undefined;
    offers.push({ type, url: url.href, scheme, schemes });
  }
  if (!offers.some(offer => offer.type === "SAI") || !offers.some(offer => offer.type === "SID")) {
    throw new Error("PPFAS offer listing incomplete");
  }
  return offers;
}
