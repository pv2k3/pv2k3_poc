import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaClient } from "@prisma/client";
import pg from "pg";
export const db = new PrismaClient();
const connection = process.env.DATABASE_URL && new URL(process.env.DATABASE_URL);
const production = process.env.APP_ENV === "production";
if (production) {
  // Keep Prisma's SSL options in its URL and use node-postgres certificate validation for lock sessions.
  for (const key of ["sslmode", "sslaccept", "sslcert", "sslkey", "sslrootcert"]) connection?.searchParams.delete(key);
}
export const locks = new pg.Pool({ connectionString: connection?.href, max: 4,
  connectionTimeoutMillis: 5000, query_timeout: 5000, keepAlive: true, keepAliveInitialDelayMillis: 10000, ...(production ? { ssl: { rejectUnauthorized: true } } : {}) });
locks.on("error", error => console.error(JSON.stringify({ event: "lock_pool_error", error: error.message })));
export const jobLease = new AsyncLocalStorage<AbortSignal>();

export function registryWrite<T>(work: (tx: any) => Promise<T>): Promise<T> {
  return db.$transaction(async tx => {
    // API writes give up quickly (the route answers 503 + Retry-After) instead of queueing behind a long
    // ingestion run and executing after the client has already timed out. Worker jobs wait their turn.
    if (!jobLease.getStore()) await tx.$queryRaw`SELECT set_config('lock_timeout', '10s', true)`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(7635081)::text`;
    const lease = jobLease.getStore();
    lease?.throwIfAborted();
    const result = await work(tx);
    lease?.throwIfAborted();
    return result;
  }, { timeout: 180000, maxWait: 15000 });
}

export function change(tx, kind: string, id: string, data: object = {}) {
  return tx.changeLog.create({ data: { kind, entityId: id, data } });
}
