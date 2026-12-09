import Redis from "ioredis";

const url = process.env.REDIS_URL;

export const redis = url ? new Redis(url, {
  connectTimeout: 1000,
  commandTimeout: 100,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
  retryStrategy: attempts => Math.min(attempts * 250, 5000),
}) : undefined;

redis?.on("error", error => {
  console.warn(JSON.stringify({ event: "search_cache_unavailable", code: "code" in error ? error.code : error.name }));
});
