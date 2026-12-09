/** Hours after which a successful run of each job is considered stale. Shared by the scheduler alerts and GET /v1/status. */
export const freshnessHours: Record<string, number> = {
  "sebi-drafts": 24,
  "ppfas-factsheets": 48,
  "360-factsheets": 48,
  "ppfas-offers": 48,
  "amfi-master": 48,
  "link-health": 48,
  lifecycle: 48,
};
