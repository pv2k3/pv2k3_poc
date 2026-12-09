import { db } from "../../config/database.ts";

type Quota = { allowed: boolean; retryAfter: number };
type Reservation = Quota & { remainingMs: number; quantity: number };

const reserved = new Map<string, { until: number; left: number; denied: boolean }>();
const pending = new Map<string, Promise<Reservation>>();
const maxCachedClients = 2048;

async function reserve(clientId: string, limit: number, quantity: number): Promise<Reservation> {
  const [result] = await db.$queryRaw<{
    allowed: boolean; retryAfter: number; remainingMs: number;
  }[]>`
    WITH clock AS (SELECT clock_timestamp() AS now),
    accepted AS (
      INSERT INTO "ClientRateWindow" ("clientId", "windowStart", "count")
      SELECT ${clientId}::uuid, date_trunc('minute', now), ${quantity}::int FROM clock
      ON CONFLICT ("clientId", "windowStart") DO UPDATE
        SET "count" = "ClientRateWindow"."count" + EXCLUDED."count"
        WHERE "ClientRateWindow"."count" + EXCLUDED."count" <= ${limit}
      RETURNING 1
    )
    SELECT EXISTS(SELECT 1 FROM accepted) AS allowed,
      greatest(1, ceil(extract(epoch FROM date_trunc('minute', now) + interval '1 minute' - now)))::int AS "retryAfter",
      floor(extract(epoch FROM date_trunc('minute', now) + interval '1 minute' - now) * 1000)::int AS "remainingMs"
    FROM clock
  `;
  if (!result.allowed && quantity > 1) return reserve(clientId, limit, 1);
  return { ...result, quantity };
}

export async function consumeQuota(clientId: string, limit: number): Promise<Quota> {
  const quantity = Math.max(1, Math.min(16, Math.floor(limit / 50)));
  if (quantity === 1) return reserve(clientId, limit, 1);
  const key = clientId + ":" + limit;
  for (;;) {
    const entry = reserved.get(key);
    const now = performance.now();
    if (entry && entry.until > now) {
      const retryAfter = Math.max(1, Math.ceil((entry.until - now) / 1000));
      if (entry.denied) return { allowed: false, retryAfter };
      if (entry.left > 0) {
        entry.left--;
        return { allowed: true, retryAfter };
      }
    }

    const inFlight = pending.get(key);
    if (inFlight) {
      await inFlight;
      continue;
    }

    const started = performance.now();
    const reservation = reserve(clientId, limit, quantity);
    pending.set(key, reservation);
    try {
      const result = await reservation;
      const until = started + result.remainingMs;
      if (until > performance.now()) {
        if (reserved.size >= maxCachedClients) reserved.delete(reserved.keys().next().value);
        reserved.set(key, { until, left: result.allowed ? result.quantity - 1 : 0, denied: !result.allowed });
      }
      return result;
    } finally {
      pending.delete(key);
    }
  }
}
