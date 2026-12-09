import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import ipaddr from "ipaddr.js";
import robotsParser from "robots-parser";
import { jobLease } from "../config/database.ts";
import { hosts } from "../modules/ingestion/ingestion.config.ts";

const agent = "MFDocumentRegistry";
const rules = new Map();
const hostQueues = new Map();
const blockedUntil = new Map();
const cache = new Map();
const maxBytes = 32 * 1024 * 1024;

export function officialUrl(value: string, base?: string): URL {
  const url = new URL(value, base);
  if (url.protocol !== "https:" || url.port || url.username || url.password || !hosts.has(url.hostname)) {
    throw new Error("Source URL outside the HTTPS allowlist");
  }
  url.hash = "";
  return url;
}

export function isLinksOnly(url: URL) {
  return url.hostname === "amc.ppfas.com" && /\.pdf$/i.test(url.pathname);
}

async function requestOnce(url: URL, headers = {}) {
  const lease = jobLease.getStore();
  lease?.throwIfAborted();
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(({ address }) => ipaddr.process(address).range() !== "unicast")) {
    throw new Error("Source resolved to a non-public address");
  }
  return new Promise<any>((resolve, reject) => {
    const req = request(url, {
      headers: { ...headers, "User-Agent": agent + "/1.0 (" + (process.env.SCRAPER_CONTACT || "Prodigy Pro assignment") + ")" },
      lookup: (_host, options, callback) => {
        const chosen = addresses[0];
        if (options.all) callback(null, addresses);
        else callback(null, chosen.address, chosen.family);
      },
      signal: lease ? AbortSignal.any([lease, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000),
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", chunk => {
        size += chunk.length;
        if (size <= maxBytes) chunks.push(chunk);
        else req.destroy(new Error("Source response exceeded size limit"));
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), url: url.href }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function politeRequest(url: URL, headers = {}) {
  const host = url.hostname;
  const previous = hostQueues.get(host) || Promise.resolve();
  const result = previous.then(async () => {
    const until = blockedUntil.get(host) || 0;
    if (Date.now() < until) throw new Error("Source temporarily blocked requests");
    const response = await requestOnce(url, headers);
    if ([403, 429].includes(response.status) && url.pathname !== "/robots.txt") {
      const retry = response.headers["retry-after"];
      const delay = /^\d+$/.test(retry || "") ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      blockedUntil.set(host, Date.now() + Math.max(60000, delay || 0));
    }
    return response;
  });
  hostQueues.set(host, result.catch(() => {}).then(() => sleep(2100)));
  return result;
}

async function permitted(url: URL) {
  let entry = rules.get(url.origin);
  if (!entry || entry.expires < Date.now()) {
    const robotsUrl = new URL("/robots.txt", url);
    const response = await politeRequest(robotsUrl);
    if (response.status !== 200 && ![403, 404, 410].includes(response.status)) {
      throw new Error("Could not confirm robots policy: " + response.status);
    }
    entry = { parser: robotsParser(robotsUrl.href, response.status === 200 ? response.body.toString() : ""), expires: Date.now() + 86400000 };
    rules.set(url.origin, entry);
  }
  return entry.parser.isAllowed(url.href, agent) !== false;
}

export async function fetchSource(input: string, options: {
  force?: boolean; validators?: { etag?: string; lastModified?: string; url: string };
} = {}) {
  let url = officialUrl(input);
  for (let hop = 0; hop <= 4; hop++) {
    if (isLinksOnly(url) || !await permitted(url)) throw new Error("Source policy excludes download");
    const cached = options.force ? undefined : cache.get(url.href);
    const headers = {};
    if (cached?.headers.etag) headers["If-None-Match"] = cached.headers.etag;
    if (cached?.headers["last-modified"]) headers["If-Modified-Since"] = cached.headers["last-modified"];
    if (!options.force && options.validators?.url === url.href &&
        (options.validators.etag || options.validators.lastModified)) {
      if (options.validators.etag) headers["If-None-Match"] = options.validators.etag;
      if (options.validators.lastModified) headers["If-Modified-Since"] = options.validators.lastModified;
    }
    const result = await politeRequest(url, headers);
    if (result.status === 304 && cached) return cached;
    if ([301, 302, 303, 307, 308].includes(result.status)) {
      if (!result.headers.location) throw new Error("Missing redirect location");
      url = officialUrl(result.headers.location, url.href);
      continue;
    }
    if (result.status === 200 && !/\.pdf$/i.test(url.pathname)) {
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      cache.set(url.href, result);
    }
    return result;
  }
  throw new Error("Too many source redirects");
}

export async function getPage(url: string) {
  const page = await fetchSource(url);
  if (page.status !== 200) throw new Error("Source returned HTTP " + page.status);
  return page;
}

export function decodePage(page) {
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(page.headers["content-type"] || "")?.[1];
  try { return new TextDecoder(charset || "utf-8").decode(page.body); }
  catch { return new TextDecoder("utf-8").decode(page.body); } // unknown charset label: do not fail the job
}
