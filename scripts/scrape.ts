import { db } from "../src/config/database.ts";
import { jobs } from "../src/jobs/worker.ts";

try {
  const names = [...new Set(process.argv.slice(2))];
  if (!names.length || names.some(name => !Object.hasOwn(jobs, name))) {
    throw new Error("Choose one or more jobs: " + Object.keys(jobs).join(", "));
  }
  if (names.includes("amfi-master") && process.env.ENABLE_AMFI !== "true") {
    throw new Error("Live AMFI master sync requires ENABLE_AMFI=true");
  }
  const runs = await db.$transaction(names.map(name => db.jobRun.create({ data: { name } })));
  for (const { id, name } of runs) console.log(JSON.stringify({ queued: id, name }));
} finally { await db.$disconnect(); }
