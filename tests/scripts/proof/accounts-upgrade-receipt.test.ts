import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, vi } from "vitest";
import { verifiedReceipt, writeReceipt } from "../../../scripts/proof/accounts-upgrade-receipt.js";

const candidate = "1".repeat(40);
const listing = {
  before: ["profile-pepper", "profile-registry-version.json", "profile-verifiers.json", "profiles.json"],
  after: ["authority-seal-key", "profile-registry-version.json", "profiles.json"],
};
const required = ["registry", "witness", "marker", "damaged-backup", "direct-open"];
const passed = (evidence: unknown) => ({ state: "passed", evidence });
const cases = required.map(passed);

it("binds the synthetic upgrade receipt to the candidate and exposes only approved evidence", () => {
  const receipt = verifiedReceipt(candidate, [passed(listing), ...cases, passed(undefined)]);
  assert.deepEqual(receipt, { candidate, source: "synthetic-v5", ...listing, verified: required });
  assert.throws(() => verifiedReceipt("short", [passed(listing), ...cases]));
});

it.each(required)("requires exactly one completed observation for %s", step => {
  const missing = cases.filter(test => test.evidence !== step);
  for (const observations of [missing, [...cases, passed(step)]]) {
    assert.throws(() => verifiedReceipt(candidate, [passed(listing), ...observations]), { message: `upgrade-unproved-${step}` });
  }
});

it("distinguishes failed cases from incomplete runs without exposing private errors", () => {
  const completed = [passed(listing), ...cases];
  for (const [state, message] of [["failed", "upgrade-case-failed"], ["skipped", "upgrade-case-incomplete"]] as const) {
    assert.throws(() => verifiedReceipt(candidate, [...completed, { state, evidence: "private-sentinel" }]), { message });
  }
});

it("rejects fresh stores, retained login files and unapproved receipt fields", () => {
  for (const observations of [
    [], [listing, listing], [{ ...listing, before: listing.after }],
    [{ ...listing, after: [...listing.after, "profile-pepper"] }],
    [{ ...listing, after: [...listing.after, "profile-verifiers.json"] }],
    [{ ...listing, after: listing.after.slice(1) }],
    [{ ...listing, extra: "private-sentinel" }],
  ]) {
    assert.throws(() => verifiedReceipt(candidate, [...observations.map(passed), ...cases]), { message: "conversion-listing-unproved" });
  }
});

it("refuses untyped metadata in place of required upgrade evidence", () => {
  const completed = [passed(listing), ...cases.filter(test => test.evidence !== "direct-open")];
  for (const evidence of [undefined, null, true, 1, "DIRECT-OPEN"]) {
    assert.throws(() => verifiedReceipt(candidate, [...completed, passed(evidence)]), { message: "upgrade-unproved-direct-open" });
  }
});

it("publishes a private receipt after the runner removes its temporary directory", () => {
  const receipt = verifiedReceipt(candidate, [passed(listing), ...cases]);
  const scratch = mkdtempSync(join(tmpdir(), "upgrade-runner-"));
  try {
    for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, scratch);
    rmdirSync(scratch);
    const path = writeReceipt(receipt);
    try {
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { candidate, source: "synthetic-v5", ...listing, verified: required });
      if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o077, 0);
    } finally {
      unlinkSync(path);
      rmdirSync(dirname(path));
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
