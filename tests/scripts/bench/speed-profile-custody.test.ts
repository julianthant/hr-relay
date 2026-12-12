import { expect, it } from "vitest";
import { requireSpeedCustody } from "../../../scripts/bench/speed-profile-custody.js";

const caller = { dispatch: "current", terminal: "caller" };
const fleet = { resources: [{ resource: "timing-window-mac2", host: "mac2", retired: false, holder: { issue: 123 } }] };
const leases = [{ issue: 123, role: "coder", session: { ...caller, host: "mac2" } }];

it("matches the holder to the caller's current session", () => {
  expect(() => requireSpeedCustody(fleet, leases, caller)).not.toThrow();
});

it.each([{}, { dispatch: "old", terminal: "caller" }, { terminal: "other", dispatch: "current" }])("refuses a missing or different caller %j", other => {
  expect(() => requireSpeedCustody(fleet, leases, other)).toThrow("timing-window-mac2");
});

it("refuses an unheld resource even with a current lease", () => {
  expect(() => requireSpeedCustody({ resources: [] }, leases, caller)).toThrow("timing-window-mac2");
});

it("rejects a held window when the matching lease runs on another machine", () => {
  const other = [{ issue: 123, role: "coder", session: { ...caller, host: "mac" } }];
  expect(() => requireSpeedCustody(fleet, other, caller)).toThrow("timing-window-mac2");
});
