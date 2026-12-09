import { db, locks, registryWrite, change, jobLease } from "../config/database.ts";
import { factsheets, ppfasAddenda, ppfasOffers, review, sebiDrafts, syncMaster, verifyLinks } from "../modules/ingestion/ingestion.service.ts";
import { nextSchemeStatus } from "../modules/scheme/scheme.lifecycle.ts";

export const jobs = {
  "amfi-master": syncMaster,
  "sebi-drafts": sebiDrafts,
  "ppfas-factsheets": () => factsheets("ppfas"),
  "360-factsheets": () => factsheets("360 one"),
  "ppfas-offers": ppfasOffers,
  "ppfas-addenda": ppfasAddenda,
  "link-health": () => verifyLinks(),
  "link-health-weekly": () => verifyLinks(true),
  lifecycle: () => registryWrite(async tx => {
    const today = new Date(new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) + "T00:00:00Z");
    const schemes = await tx.scheme.findMany({ where: { OR: [
      { status: { in: ["DRAFT_FILED", "WITHDRAWN"] }, nfoOpen: { lte: today }, nfoClose: { gte: today } },
      { status: "NFO_OPEN", nfoClose: { lt: today } },
      { status: { in: ["ACTIVE", "INACTIVE", "NFO_CLOSED"] }, maturity: { lte: today } },
    ] } });
    for (const scheme of schemes) {
      const evidence = ["DRAFT_FILED", "WITHDRAWN"].includes(scheme.status) ? "nfo_open_date_reached"
        : scheme.status === "NFO_OPEN" ? "nfo_close_date_passed" : "confirmed_maturity_date_reached";
      const current = nextSchemeStatus(scheme.status, evidence);
      if (!current) continue;
      const proof = await tx.attributeHistory.findFirst({ where: { schemeId: scheme.id,
        field: current === "MATURED" ? "maturity" : current === "NFO_OPEN" ? "nfoOpen" : "nfoClose" }, orderBy: { recordedAt: "desc" } });
      if (!proof) continue;
      await tx.scheme.update({ where: { id: scheme.id }, data: { status: current, statusHistory: { create: {
        previous: scheme.status, current, evidenceUrl: proof.evidenceUrl,
        effectiveOn: current === "MATURED" ? scheme.maturity : current === "NFO_OPEN" ? scheme.nfoOpen : new Date(+scheme.nfoClose + 86400000),
      } } } });
      await change(tx, "scheme", scheme.id, { status: current });
    }
    const agingThreshold = new Date(+today);
    agingThreshold.setUTCMonth(agingThreshold.getUTCMonth() - 8);
    const aging = await tx.scheme.findMany({ where: { status: "DRAFT_FILED", statusHistory: {
      some: { current: "DRAFT_FILED", effectiveOn: { lte: agingThreshold } },
    } }, select: { id: true, name: true } });
    for (const scheme of aging) await review(tx, "draft_observation_date_required", { schemeId: scheme.id, name: scheme.name });
    // An NFO whose recorded window already ended while the scheme is still a draft cannot move on its own:
    // ask a human to confirm the outcome instead of leaving it stuck silently.
    const stuck = await tx.scheme.findMany({ where: { status: { in: ["DRAFT_FILED", "WITHDRAWN"] }, nfoClose: { lt: today } },
      select: { id: true, name: true } });
    for (const scheme of stuck) await review(tx, "lifecycle_dates_passed", { schemeId: scheme.id, name: scheme.name });
    return { found: schemes.length + aging.length + stuck.length, failed: 0 };
  }),
};

/** Runs at most one due job. Returns true when a job was claimed, so the caller can poll again immediately. */
export async function processOne(shutdown?: AbortSignal): Promise<boolean> {
  const stale = new Date(Date.now() - 90000);
  const due = { OR: [
    { status: "QUEUED", dueAt: { lte: new Date() } },
    { status: "RUNNING", OR: [{ heartbeatAt: { lt: stale } }, { heartbeatAt: null, startedAt: { lt: stale } }] },
  ] };
  const run = await db.jobRun.findFirst({ where: due, orderBy: [{ dueAt: "asc" }, { id: "asc" }] });
  if (!run) return false;
  const connection = await locks.connect();
  let locked = false;
  let ran = false;
  const lease = new AbortController();
  const onConnectionError = (error: Error) => lease.abort(error);
  // A deploy or restart stops the job at its next checkpoint and hands it back to the queue.
  const onShutdown = () => lease.abort(new Error("Worker shutting down"));
  shutdown?.addEventListener("abort", onShutdown, { once: true });
  connection.on("error", onConnectionError);
  try {
    const result = await connection.query("SELECT pg_try_advisory_lock(7635082) AS locked");
    locked = result.rows[0].locked;
    if (!locked) return false;
    const identity = { id: run.id, status: "RUNNING", attempts: run.attempts + 1 };
    if (run.attempts >= 3 || !Object.hasOwn(jobs, run.name)) {
      await db.jobRun.updateMany({ where: { id: run.id, attempts: run.attempts, ...due },
        data: { status: "FAILED", finishedAt: new Date(), error: "Job exhausted its attempts or is no longer configured" } });
      return true;
    }
    const now = new Date();
    const claimed = await db.jobRun.updateMany({ where: { id: run.id, attempts: run.attempts, ...due },
      data: { status: "RUNNING", startedAt: now, heartbeatAt: now, attempts: { increment: 1 }, finishedAt: null } });
    if (!claimed.count) return false;
    ran = true;
    const heartbeatTimer = setInterval(async () => {
      try {
        const result = await connection.query('UPDATE "JobRun" SET "heartbeatAt"=clock_timestamp() WHERE id=$1 AND status=$2 AND attempts=$3',
          [run.id, "RUNNING", identity.attempts]);
        if (!result.rowCount) lease.abort(new Error("Job ownership changed"));
      } catch (error) { lease.abort(error); }
    }, 15000).unref();
    const started = Date.now();
    try {
      const { found, failed, continuation } = await jobLease.run(lease.signal, jobs[run.name]);
      lease.signal.throwIfAborted();
      await db.$transaction(async tx => {
        const result = await tx.jobRun.updateMany({ where: identity, data: { found, failed, status: failed ? "PARTIAL" : "SUCCEEDED",
          finishedAt: new Date(), error: null, durationMs: Date.now() - started } });
        if (result.count && continuation) {
          const dedupeKey = "continue:" + run.id;
          await tx.jobRun.upsert({ where: { dedupeKey }, update: {},
            create: { name: run.name, dedupeKey, dueAt: new Date(Date.now() + 3000) } });
        }
      });
      console.log(JSON.stringify({ event: "job_finished", job: run.name, runId: run.id, found, failed, durationMs: Date.now() - started }));
    } catch (error) {
      if (lease.signal.aborted) {
        if (shutdown?.aborted) {
          // Shutdown is not a failure: give the attempt back so a deploy cannot exhaust the retry budget.
          await db.jobRun.updateMany({ where: identity, data: { status: "QUEUED", attempts: run.attempts, dueAt: new Date(), startedAt: null, heartbeatAt: null } })
            .catch(() => {});
          console.log(JSON.stringify({ event: "job_requeued_on_shutdown", job: run.name, runId: run.id }));
          return ran;
        }
        console.error(JSON.stringify({ event: "job_lease_lost", job: run.name, runId: run.id, error: String(error) }));
        return ran;
      }
      const retry = identity.attempts < 3;
      await db.jobRun.updateMany({ where: identity, data: { status: retry ? "QUEUED" : "FAILED",
        dueAt: retry ? new Date(Date.now() + identity.attempts * 60000) : run.dueAt,
        error: String(error), durationMs: Date.now() - started, finishedAt: new Date() } });
      console.error(JSON.stringify({ event: "job_failure", job: run.name, runId: run.id, retry, error: String(error) }));
    } finally {
      clearInterval(heartbeatTimer);
    }
  } finally {
    shutdown?.removeEventListener("abort", onShutdown);
    let destroy = lease.signal.aborted;
    if (locked && !destroy) {
      try { await connection.query("SELECT pg_advisory_unlock(7635082)"); }
      catch { destroy = true; }
    }
    connection.removeListener("error", onConnectionError);
    connection.release(destroy);
  }
  return ran;
}
