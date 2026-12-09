import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { db } from "../../config/database.ts";
import { consumeQuota } from "./rate-limit.ts";

function digest(value: string, secret = process.env.API_KEY_SECRET) {
  if (!secret || secret.length < 32) throw new Error("API_KEY_SECRET must contain at least 32 characters");
  return createHmac("sha256", secret).update(value).digest();
}

export async function issueKey(tx, clientId: string, expiresAt?: Date) {
  const prefix = randomBytes(8).toString("hex");
  const token = "mfk_" + prefix + "_" + randomBytes(32).toString("base64url");
  const row = await tx.apiKey.create({ data: { prefix, clientId, hash: digest(token).toString("hex"), expiresAt } });
  return { keyId: row.id, token };
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Failed attempts per source address. Bad tokens cost a database lookup, so a flood is cut off before it.
const failures = new Map<string, { count: number; until: number }>();
const failureLimit = 30;
export function noteFailure(address: string) {
  const now = Date.now();
  const entry = failures.get(address);
  if (!entry || entry.until <= now) {
    if (failures.size >= 5000) failures.delete(failures.keys().next().value);
    failures.set(address, { count: 1, until: now + 60000 });
  } else entry.count++;
}
export function blocked(address: string) {
  const entry = failures.get(address);
  return !!entry && entry.until > Date.now() && entry.count > failureLimit;
}

export async function authenticate(req, res, next) {
  const address = req.ip || "unknown";
  if (blocked(address)) {
    res.set("Retry-After", "60");
    throw new HttpError(429, "Too many failed authentication attempts");
  }
  const token = /^Bearer (mfk_([a-f0-9]{16})_[\w-]{43})$/i.exec(req.get("authorization") || "");
  if (!token) { noteFailure(address); throw new HttpError(401, "A valid bearer key is required"); }
  const [row] = await db.$queryRaw<{
    clientId: string; hash: string; revokedAt: Date | null; expiresAt: Date | null;
    scope: string; name: string; rateLimit: number;
  }[]>`
    SELECT k."clientId", k.hash, k."revokedAt", k."expiresAt", c.scope, c.name, c."rateLimit"
    FROM "ApiKey" k JOIN "ApiClient" c ON c.id=k."clientId" WHERE k.prefix=${token[2]}
  `;
  const expected = row ? Buffer.from(row.hash, "hex") : Buffer.alloc(32);
  // During a secret rotation, keys issued under API_KEY_SECRET_PREVIOUS keep working until it is removed.
  const previous = process.env.API_KEY_SECRET_PREVIOUS;
  const matches = timingSafeEqual(digest(token[1]), expected) ||
    (!!previous && previous.length >= 32 && timingSafeEqual(digest(token[1], previous), expected));
  if (!matches || !row || row.revokedAt || (row.expiresAt && row.expiresAt <= new Date())) {
    noteFailure(address);
    throw new HttpError(401, "The bearer key is invalid or expired");
  }
  const quota = await consumeQuota(row.clientId, row.rateLimit);
  if (!quota.allowed) {
    res.set("Retry-After", String(quota.retryAfter));
    throw new HttpError(429, "Client rate limit exceeded");
  }
  req.client = { id: row.clientId, name: row.name, scope: row.scope };
  next();
}

export function requireAdmin(req, _res, next) {
  if (req.client.scope !== "admin") throw new HttpError(403, "Admin scope required");
  next();
}
