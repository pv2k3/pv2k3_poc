/** Structured log plus an optional webhook (Slack-compatible `text` payload) so stale sources are not silent. */
export async function alert(event: Record<string, unknown>, target = process.env.ALERT_WEBHOOK_URL) {
  console.error(JSON.stringify(event));
  if (!target) return false;
  // https is required in production; plain http is allowed only for an explicit local development target.
  const allowed = target.startsWith("https://") || (process.env.APP_ENV !== "production" && /^http:\/\/(?:localhost|127\.0\.0\.1)[:/]/.test(target));
  if (!allowed) {
    console.error(JSON.stringify({ event: "alert_target_rejected", reason: "ALERT_WEBHOOK_URL must be https" }));
    return false;
  }
  try {
    const response = await fetch(target, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "MF registry: " + JSON.stringify(event), ...event }), signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return true;
  } catch (error) {
    console.error(JSON.stringify({ event: "alert_delivery_failed", error: String(error) }));
    return false;
  }
}

/** Jobs whose last success is older than their freshness window (and that have existed at least that long). */
export async function staleJobs(db, names: string[], windows: Record<string, number>, now = Date.now()) {
  const stale: Record<string, unknown>[] = [];
  for (const name of names) {
    const hours = windows[name];
    if (!hours) continue;
    const last = await db.jobRun.findFirst({
      where: { name, OR: [{ status: "SUCCEEDED" }, { status: "PARTIAL", found: { gt: 0 } }] },
      orderBy: { finishedAt: "desc" }, select: { finishedAt: true },
    });
    if (last?.finishedAt && now - +last.finishedAt <= hours * 3600000) continue;
    const first = await db.jobRun.findFirst({ where: { name }, orderBy: { createdAt: "asc" } });
    if (first && now - +first.createdAt >= hours * 3600000) {
      stale.push({ event: "source_stale", job: name, freshnessHours: hours, lastCompleted: last?.finishedAt || null });
    }
  }
  return stale;
}
