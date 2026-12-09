import { writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { db, locks } from "../config/database.ts";
import { configuration } from "../config/env.ts";
import { jobs, processOne } from "./worker.ts";
import { freshnessHours } from "./freshness.ts";
import { alert, staleJobs } from "./alerts.ts";
configuration("worker");

// The container health check reads this file's age: a wedged or crashed loop stops touching it.
const aliveFile = process.env.WORKER_ALIVE_FILE || "/tmp/worker-alive";
const touchAlive = () => { try { writeFileSync(aliveFile, String(Date.now())); } catch { /* read-only fs: health check is optional */ } };


const defaultSchedule = {
  "amfi-master": ["23:30"],
  "sebi-drafts": ["07:00", "19:00"],
  "ppfas-factsheets": ["08:00"],
  "360-factsheets": ["08:10"],
  "ppfas-offers": ["09:00"],
  "ppfas-addenda": ["Mon 09:30"],
  "link-health": ["10:00"],
  "link-health-weekly": ["Sun 11:00"],
  lifecycle: ["00:15"],
};

const schedules = process.env.JOB_SCHEDULE ? JSON.parse(process.env.JOB_SCHEDULE) : defaultSchedule;
for (const [name, times] of Object.entries(schedules)) {
  if (!Object.hasOwn(jobs, name) || !Array.isArray(times) || times.some(time =>
    typeof time !== "string" || !/^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) )?(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))) {
    throw new Error("Invalid schedule for " + name);
  }
}
const localClock = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata",
  year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

async function schedule() {
  const parts = Object.fromEntries(localClock.formatToParts(new Date()).map(part => [part.type, part.value]));
  const date = parts.year + "-" + parts.month + "-" + parts.day;
  const now = parts.hour + ":" + parts.minute;
  for (const [name, times] of Object.entries(schedules)) {
    if (name === "amfi-master" && process.env.ENABLE_AMFI !== "true") continue;
    for (const slot of times as string[]) {
      const [day, time] = slot.includes(" ") ? slot.split(" ") : [undefined, slot];
      if ((day && day !== parts.weekday) || time > now) continue;
      const dedupeKey = name + ":" + date + ":" + time;
      await db.jobRun.upsert({ where: { dedupeKey }, update: {},
        create: { name, dedupeKey, dueAt: new Date(date + "T" + time + ":00+05:30") } });
    }
  }
}

let lastStalenessCheck = 0;
async function reportStaleness() {
  const now = Date.now();
  if (now - lastStalenessCheck < 3600000) return;
  lastStalenessCheck = now;
  const names = Object.keys(freshnessHours).filter(name => Object.hasOwn(schedules, name) &&
    (name !== "amfi-master" || process.env.ENABLE_AMFI === "true"));
  for (const event of await staleJobs(db, names, freshnessHours)) await alert(event);
}

const shutdown = new AbortController();
process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());
let lastMaintenance = 0;

/** Keeps unbounded tables bounded. Windows are env-tunable; defaults keep a year of change history. */
async function maintain() {
  const days = (name: string, fallback: number) => {
    const value = Number(process.env[name]);
    return new Date(Date.now() - (Number.isFinite(value) && value > 0 ? value : fallback) * 86400000);
  };
  await db.clientRateWindow.deleteMany({ where: { windowStart: { lt: new Date(Date.now() - 86400000) } } });
  await db.jobRun.deleteMany({ where: { createdAt: { lt: days("RETAIN_JOB_RUN_DAYS", 90) }, status: { in: ["SUCCEEDED", "PARTIAL", "FAILED"] } } });
  await db.reviewItem.deleteMany({ where: { resolvedAt: { lt: days("RETAIN_REVIEW_DAYS", 180) } } });
  await db.changeLog.deleteMany({ where: { changedAt: { lt: days("RETAIN_CHANGE_DAYS", 365) } } });
  // Listing snapshots that no document version cites are only history; the cited ones are the evidence and stay.
  await db.sourcePage.deleteMany({ where: { fetchedAt: { lt: days("RETAIN_SOURCE_PAGE_DAYS", 90) }, versions: { none: {} } } });
}
let ran = false;
touchAlive();
setInterval(touchAlive, 15000).unref(); // keeps the file fresh during long jobs; a blocked event loop stops it
try {
  while (!shutdown.signal.aborted) {
    ran = false;
    try {
      await schedule();
      await reportStaleness();
      if (Date.now() - lastMaintenance >= 3600000) {
        lastMaintenance = Date.now();
        await maintain();
      }
      touchAlive();
      if (!shutdown.signal.aborted) ran = await processOne(shutdown.signal);
    } catch (error) {
      console.error(JSON.stringify({ event: "worker_error", error: String(error) }));
    }
    touchAlive();
    // After a job, look for the next one straight away (continuations, queued backlog) instead of idling 10 s.
    try { await wait(ran ? 1000 : 10000, undefined, { signal: shutdown.signal }); }
    catch (error) { if (!shutdown.signal.aborted) throw error; }
  }
} finally {
  await Promise.all([db.$disconnect(), locks.end()]);
}
