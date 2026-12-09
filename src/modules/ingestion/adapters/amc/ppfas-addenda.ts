import { load } from "cheerio";
import { parse } from "acorn";
import { officialUrl } from "../../../../shared/http.ts";

function literal(node): unknown {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "ArrayExpression") return node.elements.map(literal);
  throw new Error("Expected literal PPFAS notice data");
}

export function parsePpfasAddenda(html: string, base: string) {
  const $ = load(html);
  const script = $("script").toArray().map(node => $(node).text())
    .find(body => /\bconst sampleNotices\s*=/.test(body));
  if (!script) throw new Error("PPFAS notices array missing");
  const ast = parse(script, { ecmaVersion: "latest" });
  const declaration = ast.body.filter(node => node.type === "VariableDeclaration")
    .flatMap(node => node.declarations).find(item => item.id.type === "Identifier" && item.id.name === "sampleNotices");
  if (declaration?.init?.type !== "ArrayExpression") throw new Error("Invalid PPFAS notices array");
  const result = new Map();
  for (const row of declaration.init.elements) {
    if (row?.type !== "ObjectExpression") throw new Error("Invalid PPFAS notice row");
    const raw = Object.fromEntries(row.properties.flatMap(property => {
      if (property.type !== "Property" || property.computed || property.key.type !== "Identifier") {
        throw new Error("Unexpected PPFAS notice field");
      }
      const key = property.key.name;
      return ["title", "date", "addendaTo", "fileUrl"].includes(key) ? [[key, literal(property.value)]] : [];
    }));
    if (!Array.isArray(raw.addendaTo) || !raw.addendaTo.every(type => typeof type === "string")) {
      throw new Error("Unexpected PPFAS addendum targets");
    }
    const targets = [...new Set(raw.addendaTo.flatMap(type => type.trim().toUpperCase().split(/[\s/,]+/))
      .filter(type => type && type !== "AND" && type !== "-"))];
    if (!targets.length) continue;
    // An unrecognised target ("FACTSHEET", "SID-KIM") keeps its raw token, so the row is routed to review
    // by the caller instead of aborting the whole listing.
    if (typeof raw.title !== "string" || typeof raw.fileUrl !== "string" || typeof raw.date !== "string") {
      throw new Error("Incomplete PPFAS addendum");
    }
    const url = officialUrl(raw.fileUrl, base);
    if (url.hostname !== "amc.ppfas.com" || !/^\/downloads\/addendum\/.*\.pdf$/i.test(url.pathname)) {
      throw new Error("Unexpected PPFAS addendum PDF location");
    }
    const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw.date);
    const iso = match && [match[3], match[2], match[1]].join("-");
    const date = iso && new Date(iso);
    if (!date || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== iso) throw new Error("Invalid addendum listing date");
    result.set(url.href, { url: url.href, title: raw.title.trim(), published: iso, targets });
  }
  if (!result.size) throw new Error("PPFAS listing yielded no addenda");
  return [...result.values()];
}
