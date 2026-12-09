import { parse } from "csv-parse/sync";

export function normalizedName(name: string) {
  return name.normalize("NFKC").toLowerCase()
    .replace(/\b(nifty|sensex)\s*(\d+)/g, "$1 $2")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// Words that only describe the legal form of an AMC ("Asset Management Company Private Limited", "Mutual Fund", "Mgmt Co Ltd").
const legalWords = new Set(["asset", "assets", "management", "managers", "manager", "investment", "investments", "mutual", "fund", "funds",
  "amc", "mgmt", "company", "co", "private", "pvt", "limited", "limite", "ltd", "holdings"]);

/** Strips "(erstwhile X)" / "(formerly known as X)" so a renamed scheme still matches its earlier record. */
export function baseName(name: string) {
  return name.replace(/\s*\(\s*(?:erstwhile|formerly|previously|earlier)\b.*$/i, "").trim() || name;
}

export function amcKey(name: string) {
  const tokens = normalizedName(name).split(" ").filter(Boolean);
  for (let changed = true; changed && tokens.length > 1;) {
    changed = false;
    const last = tokens.at(-1);
    // "(India)" after "Asset Management" is part of the legal suffix; "Nippon India" or "Bank of India" is the brand.
    if (legalWords.has(last) || (last === "india" && tokens.length > 2 && legalWords.has(tokens.at(-2)))) {
      tokens.pop();
      changed = true;
    }
  }
  const key = tokens.join(" ");
  if (key === "kotak mahindra") return "kotak";
  if (key === "nippon life india" || key === "nippon life") return "nippon india";
  if (/^(?:360 one|iifl)/.test(key)) return "360 one";
  if (/^(?:ppfas|parag parikh)/.test(key)) return "ppfas";
  return key;
}

function validIsin(value: string) {
  if (!/^IN[A-Z0-9]{9}\d$/.test(value)) return false;
  const digits = [...value].map(char => /\d/.test(char) ? char : String(char.charCodeAt(0) - 55)).join("");
  return [...digits].reverse().reduce((sum, digit, index) => {
    const number = Number(digit) * (index % 2 ? 2 : 1);
    return sum + (number > 9 ? number - 9 : number);
  }, 0) % 10 === 0;
}

/**
 * Plan names are free text and inconsistent ("- Regular Growth", "-Regular - IDCW", "Growth - Direct Plan").
 * Reduce them to a small vocabulary so clients can filter; the raw text stays in Plan.name.
 */
export function normalizePlan(text: string, planType?: string, option?: string) {
  const source = [planType, text].filter(Boolean).join(" ");
  const type = /\bdirect\b/i.test(source) ? "Direct" : /\bregular\b/i.test(source) ? "Regular"
    : /\bsuper institutional\b/i.test(source) ? "Super Institutional" : /\binstitutional\b/i.test(source) ? "Institutional"
    : /\bretail\b/i.test(source) ? "Retail" : /\bunclaimed\b/i.test(source) ? "Unclaimed" : null;
  // Real AMFI option text includes typos ("IDWC"), "Cumulative", and dozens of "Unclaimed Redemption ..." variants.
  const value = [option, text].filter(Boolean).join(" ");
  const kind = /\bunclaimed\b/i.test(value) ? "Unclaimed Redemption"
    : /\bbonus\b/i.test(value) ? "Bonus"
    : /reinvest/i.test(value) ? "IDCW Reinvestment"
    : /\b(?:payout|payment)\b/i.test(value) ? "IDCW Payout"
    : /\b(?:idcw|idwc|dividend|income distribution)\b/i.test(value) ? "IDCW"
    : /\b(?:growth|cumulative)\b/i.test(value) ? "Growth" : null;
  return { planType: type, option: kind };
}

const navDate = (value: string) => {
  const text = value.trim();
  if (!/^\d{2}-[A-Za-z]{3}-\d{4}$/.test(text)) return null;
  const parsed = new Date(text + " UTC");
  return Number.isFinite(+parsed) ? parsed : null;
};

export interface MasterStats { navRows: number; skippedNavRows: number; duplicateNavCodes: number;
  duplicateCsvCodes: number; navOrphans: number; invalidIsins: number; }

/**
 * The NAV file is read by header name, so a 6 column feed (no Plan/Option) and an 8 column feed both work,
 * and an added or reordered column cannot break the join. Bad rows are skipped and counted, not fatal.
 */
export function parseMasterDetailed(csv: string, nav: string) {
  const stats: MasterStats = { navRows: 0, skippedNavRows: 0, duplicateNavCodes: 0, duplicateCsvCodes: 0, navOrphans: 0, invalidIsins: 0 };
  const lines = nav.trim().split(/\r?\n/);
  const header = lines[0].split(";").map(cell => cell.trim().toLowerCase());
  const column = (name: string) => header.indexOf(name);
  const at = { code: column("scheme code"), value: column("net asset value"), date: column("date"),
    plan: column("plan"), option: column("option") };
  if (at.code !== 0 || at.value < 0 || at.date < 0) throw new Error("Unexpected NAV header");
  const activity = new Map();
  for (const line of lines.slice(1)) {
    if (!/^\d+;/.test(line)) continue;
    const columns = line.split(";");
    // Rows with the wrong width (a stray ";" in a name) are dropped individually.
    if (columns.length !== header.length) { stats.skippedNavRows++; continue; }
    const code = columns[at.code].trim();
    if (activity.has(code)) { stats.duplicateNavCodes++; continue; }
    // "N.A." or a blank NAV is not a published price, so the date alone does not prove activity.
    const priced = Number.isFinite(Number(columns[at.value].replace(/,/g, ""))) && columns[at.value].trim() !== "";
    activity.set(code, { planType: at.plan >= 0 ? columns[at.plan].trim() : "", option: at.option >= 0 ? columns[at.option].trim() : "",
      lastNavDate: priced ? navDate(columns[at.date]) : null });
    stats.navRows++;
  }
  // If almost no NAV date parses, the publisher changed the format; stop rather than flip every scheme to inactive.
  let dated = 0;
  for (const value of activity.values()) if (value.lastNavDate) dated++;
  if (stats.navRows > 50 && dated < stats.navRows * 0.5) throw new Error("AMFI NAV dates unusable: " + dated + " of " + stats.navRows);
  const rows = parse(csv, { bom: true, relax_quotes: true, skip_empty_lines: true, trim: true, columns(headers) {
    const trimmed = headers.map(item => item.trim());
    for (const key of ["AMC", "Code", "Scheme Name", "Scheme Category", "Scheme NAV Name"]) {
      if (!trimmed.includes(key)) throw new Error("Missing AMFI CSV column: " + key);
    }
    return trimmed;
  } });
  const codes = new Set();
  if (!rows.length || !activity.size) throw new Error("Empty AMFI feed");
  const parsed = [];
  for (const row of rows) {
    const code = row.Code;
    const name = row["Scheme Name"];
    const amc = row.AMC;
    if (!/^\d+$/.test(code) || !name || !amc) throw new Error("Invalid AMFI CSV row: " + code);
    if (codes.has(code)) { stats.duplicateCsvCodes++; continue; }
    codes.add(code);
    // AMFI currently merges both ISIN columns under one header; a future split must not lose the second one.
    const raw = Object.keys(row).filter(key => key.startsWith("ISIN")).map(key => row[key] || "").join("")
      .toUpperCase().replace(/[^A-Z0-9]/g, "");
    const candidates = raw.match(/.{12}/g) || [];
    const isins = candidates.filter(validIsin);
    stats.invalidIsins += candidates.length - isins.length;
    const active = activity.get(code);
    const planName = row["Scheme NAV Name"] || name;
    const plan = normalizePlan(planName, active?.planType, active?.option);
    parsed.push({ code, name, amc, key: amcKey(amc), isins, category: row["Scheme Category"], planName,
      launchDate: navDate(row["Launch Date"] || ""),
      planType: plan.planType || active?.planType || null, option: plan.option || active?.option || null,
      lastNavDate: active?.lastNavDate ?? null });
  }
  for (const code of activity.keys()) if (!codes.has(code)) stats.navOrphans++;
  return { rows: parsed, stats };
}

export function parseMaster(csv: string, nav: string) {
  return parseMasterDetailed(csv, nav).rows;
}
