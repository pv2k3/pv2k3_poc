import { app, setDraining } from "./app.ts";
import { db } from "./config/database.ts";
import { configuration } from "./config/env.ts";
import { redis } from "./config/redis.ts";

const { PORT } = configuration("api");
await db.$connect();
const server = app.listen(PORT, () => console.log(JSON.stringify({ event: "listening", port: PORT })));
server.requestTimeout = 30000;
server.headersTimeout = 10000;
server.keepAliveTimeout = 5000;

function shutdown() {
  setDraining();
  const deadline = setTimeout(() => {
    server.closeAllConnections();
    process.exit(1);
  }, 15000).unref();
  server.close(async error => {
    redis?.disconnect();
    try { await db.$disconnect(); }
    finally {
      clearTimeout(deadline);
      process.exit(error ? 1 : 0);
    }
  });
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
