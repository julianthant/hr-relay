export const retainedIdentity = {
  recordId: "fixture-record", eid: "10000001", workEmail: "fixture@example.test", personalEmail: null,
};

export const changedEmails = [
  ["work", { workEmail: "prior@example.test" }],
  ["personal", { personalEmail: "prior@example.test" }],
] as const;

export const unsupportedIdentityRows = [
  ["hidden label", "<th><span hidden>UCPath Employee ID</span></th><td>10000001</td>", "10000001"],
  ["hidden value", "<th>UCPath Employee ID</th><td><span hidden>10000001</span></td>", "10000001"],
  ["transparent value", '<th>UCPath Employee ID</th><td><span style="opacity:0">10000001</span></td>', "10000001"],
  ["input instead of blank", '<th>UCPath Employee ID</th><td><input value="10000002"></td>', null],
  ["control beside text", "<th>UCPath Employee ID</th><td>10000001<select></select></td>", "10000001"],
  ["duplicate rendered label", "<th>UCPath Employee ID</th><td>10000001</td><th>UCPath Employee ID<span hidden>suffix</span></th><td>10000002</td>", "10000001"],
] as const;
