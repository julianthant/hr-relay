// @vitest-environment jsdom
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { retryLaunchReason, settleCommandResult } from "../../../../src/dashboard/app/commands/command-result.js";
import { CommandRejectionCodeSchema, CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { UNKNOWN_EFFECT_CODES } from "../../../../src/rules/commands/command-lifecycle.js";

const COMMAND_ID = "0f3b6d5a-2e5a-4b8f-9a4e-1c2d3e4f5a6b";
const RUN_ID = "8a1c9d2e-3f4b-4c5d-8e9f-0a1b2c3d4e5f";

const settle = (raw: unknown) => settleCommandResult(CommandResultSchema.parse(raw));

const CONFLICT_MESSAGE = "the run moved while this was open.";
const REJECTED_MESSAGE = "run is terminal; corrections apply only to a resumable run";

const conflictOf = (currentVersion: number, message = CONFLICT_MESSAGE) =>
  settle({ state: "conflict", commandId: COMMAND_ID, currentVersion, message });

const rejectedOf = (code: string, message = REJECTED_MESSAGE) =>
  settle({ state: "rejected", commandId: COMMAND_ID, code, message });

describe("settleCommandResult", () => {
  it("settles both landing arms as applied, and says which was a replay", () => {
    const targets = [{ family: "run", runId: RUN_ID }];
    assert.deepEqual(
      settle({ state: "applied", commandId: COMMAND_ID, affectedTargets: targets }),
      { kind: "applied", replayed: false },
    );
    assert.deepEqual(
      settle({ state: "already-applied", commandId: COMMAND_ID, affectedTargets: targets }),
      { kind: "applied", replayed: true },
    );
  });

  it("settles a CAS conflict as a REFUSAL carrying the server's own version", () => {
    const settlement = conflictOf(7);
    assert.equal(settlement.kind, "refused");
    if (settlement.kind !== "refused") return;
    assert.equal(settlement.reason, "conflict");
    assert.match(settlement.problem, /the run moved while this was open\./u);
    assert.match(settlement.problem, /version 7/u);
    assert.match(settlement.problem, /reopen the run to see what changed/u);
    assert.doesNotMatch(settlement.problem, /try again/iu);
  });

  it("carries a conflict's `currentVersion` as a NUMBER, for a surface that lays it out itself", () => {
    const settlement = conflictOf(41);
    assert.equal(settlement.kind === "refused" && settlement.reason === "conflict"
      ? settlement.currentVersion
      : undefined, 41);
  });

  it("keeps a conflict's `message` UNCOMPOSED — it is the wire's sentence, not the fold's", () => {
    const settlement = conflictOf(2);
    if (settlement.kind !== "refused" || settlement.reason !== "conflict") {
      assert.fail("a conflict must settle as a conflict refusal");
      return;
    }
    assert.equal(settlement.message, CONFLICT_MESSAGE);
    assert.notEqual(settlement.problem, settlement.message);
  });

  it("passes a kernel rejection's own sentence through UNCHANGED", () => {
    assert.deepEqual(rejectedOf("invalid-state"), {
      kind: "refused",
      reason: "rejected",
      problem: REJECTED_MESSAGE,

      message: REJECTED_MESSAGE,
      code: "invalid-state",
    });
  });

  it("carries EVERY rejection code that proves no effect, verbatim", () => {
    const unknown: readonly string[] = UNKNOWN_EFFECT_CODES;
    for (const code of CommandRejectionCodeSchema.options.filter(option => !unknown.includes(option))) {
      const settlement = rejectedOf(code);
      assert.equal(
        settlement.kind === "refused" && settlement.reason === "rejected" ? settlement.code : undefined,
        code,
        `the fold must carry the ${code} rejection code`,
      );
    }
  });

  it("never folds a reply whose effect is unknown into a refusal", () => {
    for (const code of UNKNOWN_EFFECT_CODES) {
      assert.throws(() => rejectedOf(code), { name: "CommandResultUnknownEffectError", message: new RegExp(`rejected ${code}`, "u") });
    }
    assert.throws(() => settle({ state: "pending", commandId: COMMAND_ID }), { name: "CommandResultUnknownEffectError", message: /pending/u });
  });

  it("keeps the two refusals distinguishable — they are different operator acts", () => {
    const conflict = conflictOf(2, "moved.");
    const rejected = rejectedOf("policy-refused", "moved.");
    assert.notDeepEqual(conflict, rejected);
    assert.equal(conflict.kind === "refused" ? conflict.reason : undefined, "conflict");
    assert.equal(rejected.kind === "refused" ? rejected.reason : undefined, "rejected");
  });

  it("answers `refused` for every refusal arm and `applied` for none of them", () => {
    assert.deepEqual(
      [
        settle({ state: "applied", commandId: COMMAND_ID, affectedTargets: [{ family: "run", runId: RUN_ID }] }).kind,
        settle({
          state: "already-applied",
          commandId: COMMAND_ID,
          affectedTargets: [{ family: "run", runId: RUN_ID }],
        }).kind,
        conflictOf(3).kind,
        rejectedOf("target-not-found").kind,
        settle({ state: "confirmation-required", commandId: COMMAND_ID, warningDigest: "d".repeat(64), message: "Confirm the warnings." }).kind,
      ],
      ["applied", "applied", "refused", "refused", "refused"],
    );
  });
});

it("shows only a served launch reason for a Retry policy refusal", () => {
  const { workflows } = FIXTURE_START_PICKER_BOOTSTRAP;
  const reason = "Cannot verify remote I-9 creation";
  const retry = (message: string) => CommandResultSchema.parse({ state: "rejected", code: "policy-refused", commandId: COMMAND_ID, message });
  assert.equal(retryLaunchReason(retry(reason), workflows), reason);
  assert.equal(retryLaunchReason(retry(reason), []), undefined);
  assert.equal(retryLaunchReason(retry(reason + " with private context"), workflows), undefined);
});
