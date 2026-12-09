import assert from "node:assert/strict";
import test from "node:test";
import { matchDocument } from "../src/modules/ingestion/ingestion.matcher.ts";
import { nextSchemeStatus } from "../src/modules/scheme/scheme.lifecycle.ts";

test("uses an alias within the stated AMC and preserves numeric distinctions", () => {
  const schemes = [
    { id: "a", amcId: "axis", name: "Axis ELSS Tax Saver Fund", aliases: ["Axis Long Term Equity Fund"] },
    { id: "b", amcId: "axis", name: "Axis Nifty 500 Index Fund", aliases: [] },
    { id: "c", amcId: "other", name: "Axis Nifty 50 Index Fund", aliases: [] },
  ];
  assert.deepEqual(matchDocument("Scheme Information Document: Axis Long Term Equity Fund", "axis", schemes),
    { status: "matched", schemeId: "a" });
  assert.deepEqual(matchDocument("Axis Nifty 50 Index Fund", "axis", schemes),
    { status: "review", candidateIds: [], reason: "unmatched" });
});

test("sends competing exact claims to review", () => {
  const schemes = [
    { id: "a", amcId: "one", name: "Sample Fund", aliases: [] },
    { id: "b", amcId: "one", name: "Renamed Fund", aliases: ["Sample Fund"] },
  ];
  assert.deepEqual(matchDocument("Sample Fund", "one", schemes),
    { status: "review", candidateIds: ["a", "b"], reason: "ambiguous" });
});

test("transitions only where the evidence supports the current state", () => {
  assert.equal(nextSchemeStatus("DRAFT_FILED", "confirmed_withdrawal"), "WITHDRAWN");
  assert.equal(nextSchemeStatus("NFO_OPEN", "nfo_close_date_passed"), "NFO_CLOSED");
  assert.equal(nextSchemeStatus("NFO_CLOSED", "recent_nav"), "ACTIVE");
  assert.equal(nextSchemeStatus("ACTIVE", "confirmed_merger"), "MERGED");
  assert.equal(nextSchemeStatus("MERGED", "recent_nav"), undefined);
  assert.equal(nextSchemeStatus("DRAFT_FILED", "confirmed_maturity_date_reached"), undefined);
});

