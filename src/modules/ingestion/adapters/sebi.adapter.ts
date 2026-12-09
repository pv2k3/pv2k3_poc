import { load } from "cheerio";
import { officialUrl } from "../../../shared/http.ts";

export function parseDrafts(html: string, base: string) {
  const $ = load(html);
  const rows = new Map();
  let skipped = 0;
  $("tr").each((_i, row) => {
    const anchor = $(row).find('a[href*="/filings/mutual-funds/"]').first();
    if (!anchor.length) return;
    const url = officialUrl(anchor.attr("href"), base);
    const title = anchor.text().trim();
    // Locale variants such as "Sept 4, 2026" are normalised to the three-letter form.
    const published = $(row).children("td").first().text().trim().replace(/^([A-Za-z]{3})[A-Za-z]*\.?(?= \d)/, "$1");
    const date = /^[A-Za-z]{3} \d{1,2}, \d{4}$/.test(published) ? new Date(published + " 00:00 UTC") : null;
    // A malformed row is skipped and reported. It must not hide every other filing in the listing.
    if (!date || !Number.isFinite(+date) || !title) { skipped++; return; }
    if (/\b(?:ISID|SIF|speciali[sz]ed investment fund)\b/i.test(title)) return;
    rows.set(url.href, { title, detailUrl: url.href, date });
  });
  if (skipped) console.warn(JSON.stringify({ event: "sebi_rows_skipped", skipped }));
  if (!rows.size) throw new Error("SEBI draft listing yielded no supported filings");
  return [...rows.values()];
}

/** The listing states how many records exist ("1 to 25 of 28 records"); more than one page means some are not read. */
export function listingTotal(html: string) {
  const match = /(\d+)\s+to\s+(\d+)\s+of\s+(\d+)\s+records/i.exec(load(html).text());
  return match ? { shown: Number(match[2]) - Number(match[1]) + 1, total: Number(match[3]) } : undefined;
}

export function parseDraftPdf(html: string, base: string) {
  const $ = load(html);
  for (const frame of $("iframe[src], a[href]").toArray()) {
    const raw = $(frame).attr("src") || $(frame).attr("href");
    const url = new URL(raw, base);
    if (url.hostname !== "www.sebi.gov.in") continue;
    const value = url.searchParams.get("file") || url.href;
    const pdf = officialUrl(value, base);
    if (/^\/sebi_data\/attachdocs\/.*\.pdf$/i.test(pdf.pathname)) return pdf.href;
  }
  throw new Error("SEBI filing PDF link missing");
}
