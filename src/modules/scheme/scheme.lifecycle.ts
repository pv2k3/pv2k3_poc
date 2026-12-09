export type SchemeStatus =
  | "DRAFT_FILED" | "WITHDRAWN" | "NFO_OPEN" | "NFO_CLOSED"
  | "ACTIVE" | "INACTIVE" | "MERGED" | "WOUND_UP" | "MATURED";

export type LifecycleEvidence =
  | "confirmed_withdrawal" | "nfo_open_date_reached" | "nfo_close_date_passed"
  | "recent_nav" | "confirmed_merger" | "trustee_wind_up_notice"
  | "confirmed_maturity_date_reached";

const transitions: Record<SchemeStatus, Partial<Record<LifecycleEvidence, SchemeStatus>>> = {
  DRAFT_FILED: {
    confirmed_withdrawal: "WITHDRAWN",
    nfo_open_date_reached: "NFO_OPEN",
    recent_nav: "ACTIVE",
  },
  WITHDRAWN: { nfo_open_date_reached: "NFO_OPEN", recent_nav: "ACTIVE" },
  NFO_OPEN: { nfo_close_date_passed: "NFO_CLOSED", recent_nav: "ACTIVE" },
  NFO_CLOSED: { recent_nav: "ACTIVE", confirmed_maturity_date_reached: "MATURED" },
  ACTIVE: {
    confirmed_merger: "MERGED",
    trustee_wind_up_notice: "WOUND_UP",
    confirmed_maturity_date_reached: "MATURED",
  },
  INACTIVE: {
    recent_nav: "ACTIVE",
    confirmed_merger: "MERGED",
    trustee_wind_up_notice: "WOUND_UP",
    confirmed_maturity_date_reached: "MATURED",
  },
  MERGED: {},
  WOUND_UP: {},
  MATURED: {},
};

export function nextSchemeStatus(
  current: SchemeStatus,
  evidence: LifecycleEvidence,
): SchemeStatus | undefined {
  return transitions[current][evidence];
}

