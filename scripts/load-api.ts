import { monitorEventLoopDelay } from "node:perf_hooks";
import { app } from "../src/app.ts";
import { db } from "../src/config/database.ts";
import { redis } from "../src/config/redis.ts";

if (!process.send) throw new Error("Run through load-10000.ts");
const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
const server = app.listen(0, "127.0.0.1", () => process.send(server.address().port));
process.on("message", message => {
  if (message === "stats") process.send({ eventLoopP95Ms: +(delay.percentile(95) / 1e6).toFixed(1),
    rssMiB: +(process.memoryUsage().rss / 1024 / 1024).toFixed(1) });
});
process.once("SIGTERM", () => {
  server.closeAllConnections();
  server.close(async () => {
    delay.disable();
    redis?.disconnect();
    await db.$disconnect();
    process.disconnect();
  });
});
