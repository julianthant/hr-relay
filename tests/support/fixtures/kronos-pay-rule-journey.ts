import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PEOPLE_DISPLAYED_EID, type PayRuleTarget, type ReviewedPayRule } from "../../../src/models/ui/new-kronos-pay-rule.js";
import { NewKronosTimecardDriverSchema } from "../../../src/models/ui/new-kronos-timecard.js";
import { assertMintedMutationCapability } from "../../../src/workflow-kit/mutation-capability.js";

export function payRuleJourneyDriver(folder: string) {
  const saved = join(folder, "saved-rule");
  let staged: ReviewedPayRule | undefined;
  return NewKronosTimecardDriverSchema.parse({
    system: "new-kronos",
    readCompensationWorkHistory: async () => assert.fail("Unexpected compensation history"),
    searchEmployee: async () => assert.fail("Unexpected employee search"),
    readSeparationTimecard: async () => assert.fail("Unexpected timecard"),
    readPayRules: async ({ emplId }: PayRuleTarget) => ({
      emplId: emplId === "10000002" ? "10000001" : emplId, observedAt: "2026-07-02T12:00:00.000Z",
      assignment: { start: "2024-01-01", end: "2026-12-31" },
      rows: [{ code: "SX-8-CT-30", effectiveDate: "2025-07-01" },
        ...existsSync(saved) ? [{ code: "SX-8-OT-30", effectiveDate: "2026-07-01" }] : []],
    }),
    stagePayRule: async (target: ReviewedPayRule) => {
      assert.equal(target.newPayRule, "SX-8-OT-30");
      assert.equal(target.effectiveDate, "2026-07-01");
      staged = target;
      return target;
    },
    read: async (id: string) => {
      assert.equal(id, PEOPLE_DISPLAYED_EID);
      assert.ok(staged);
      return staged.emplId;
    },
    savePayRule: async (target: ReviewedPayRule, capability: unknown) => {
      assertMintedMutationCapability(capability);
      assert.deepEqual(target, staged);
      writeFileSync(saved, target.newPayRule, { flag: "wx" });
      if (target.emplId === "10000003") throw new Error("Lost Save response");
    },
  });
}
