import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import * as buildId from "../../../src/backend/runtime/build-id.js";
import type { RunStateFact } from "../../../src/backend/storage/sqlite/run-state-facts.js";
import { SearchPersonMatchOutputSchema } from "../../../src/models/systems/ucpath/search-person-match.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";
import { answerParkedSave, parkedSaveOf } from "../../support/helpers/backend/parked-save-answer.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});
const signal = () => new AbortController().signal;
const OTHER_FINGERPRINT = FingerprintSchema.parse("b".repeat(64));

async function parkedHire() {
  const person = { emplId: "10800000", name: "Hire, Fixture" };
  const h = await world.executionFixture(false, { match: "unique", ssn: "123-45-6789",
    personMatch: SearchPersonMatchOutputSchema.parse({ hits: [person], confirmed: [person], dropped: [] }),
    hire: { submitFailure: new Error("Synthetic lost hire response") } });
  return parked(h, "ucpath/create-hire", 0);
}

async function parkedProfile() {
  const h = await world.executionFixture(false, { match: "unique", selectedRow: true });
  const save = h.i9.saveProfile.bind(h.i9);
  h.i9.saveProfile = async capability => {
    await save(capability);
    throw new Error("Synthetic lost I-9 response");
  };
  return parked(h, "i9/create-profile", 1);
}

async function parked(h: Awaited<ReturnType<typeof world.executionFixture>>, taskId: string, reviews: number) {
  const root = h.start();
  const { runId } = root.envelope;
  await h.execution.execute(root, signal());
  const { intent } = parkedSaveOf(h.database, runId);
  assert.equal(intent.taskId, taskId);
  assert.equal(h.database.authority.gateResults.listByRun(runId).filter(row => String(row.gateId) === "hire-review").length, reviews);
  const effects = () => ({ calls: h.calls.length, i9: [...h.i9.events], hire: [...h.hire.events] });
  const answer = (type: Parameters<typeof answerParkedSave>[2]) =>
    answerParkedSave({ database: h.database, clock: h.clock, kernel: h.rawExecution.kernel }, runId, type);
  const before = effects();
  vi.spyOn(buildId, "currentBuildId").mockReturnValue(OTHER_FINGERPRINT);
  return { h, root, runId, intent, answer, assertUntouched: () => assert.deepEqual(effects(), before) };
}

const saves = [
  { save: "Create Hire", park: parkedHire },
  { save: "the I-9 profile", park: parkedProfile },
];

describe("an answer given after a Relay update", () => {
  it.each(saves.flatMap(row => (["Saved", "recheck-write"] as const).map(type => ({ ...row, type }))))(
    "keeps $save parked without a read on $type", async ({ park, type }) => {
      const { h, root, runId, intent, answer, assertUntouched } = await park();
      assert.equal(answer(type).state, "applied");
      await h.rawExecution.execute(root, signal());
      const held = parkedSaveOf(h.database, runId).intent;
      assert.equal(held.currentAttemptId, intent.currentAttemptId);
      assert.equal(held.generation, intent.generation);
      assert.equal(held.recheck, undefined);
      if (type === "Saved") assert.equal(held.message, "Saved cannot confirm a write parked by an earlier Relay build.");
      assertUntouched();
    });

  it.each(saves)("ends the run of $save on Mark as failed", async ({ park }) => {
    const { h, root, runId, intent, answer, assertUntouched } = await park();
    assert.equal(answer("fail-read-back").state, "applied");
    await h.rawExecution.execute(root, signal());
    const lifecycle = h.database.authority.runs.get(runId)?.lifecycle;
    assert.ok(lifecycle?.state === "terminal" && lifecycle.outcome === "failed");
    assert.equal(h.database.authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
    assertUntouched();
  });

  type Finished = Extract<RunStateFact, { kind: "step-finished" }>;
  it.each<{ label: string; change: (fact: Finished) => Finished | undefined }>([
    { label: "is missing", change: () => undefined },
    { label: "belongs to another run", change: fact => ({ ...fact, execution: `other-trace/${fact.execution.split("/").at(-1)}` }) },
    { label: "belongs to another gate", change: fact => ({ ...fact, execution: fact.execution.replace("/hire-review#", "/roster-choice#") }) },
    { label: "was recorded after the save started", change: fact => ({ ...fact, at: "2099-01-01T00:00:00.000Z" }) },
    { label: "says the step finished", change: fact => ({ ...fact, outcome: "done", notRunReason: null }) },
    { label: "gives another reason", change: fact => ({ ...fact, notRunReason: "branch-not-selected" }) },
  ])("refuses in plain words when the skipped review record $label", async ({ change }) => {
    const { h, runId, answer, assertUntouched } = await parkedHire();
    const before = parkedSaveOf(h.database, runId);
    let changed = 0;
    h.setRepositoryView(repositories => ({ ...repositories, runStateFacts: { ...repositories.runStateFacts,
      list: id => repositories.runStateFacts.list(id).flatMap(row => {
        if (row.fact.kind !== "step-finished" || !row.fact.execution.includes("/hire-review#")) return [row];
        changed += 1;
        const fact = change(row.fact);
        return fact === undefined ? [] : [{ ...row, fact }];
      }) } }));
    const results = (["Saved", "recheck-write"] as const).map(answer);
    h.setRepositoryView(undefined);
    assert.ok(changed > 0);
    for (const result of results) {
      assert.ok(result.state === "rejected");
      assert.equal(result.code, "invalid-state");
      assert.equal(result.message, "Relay cannot prove what the review step of this run decided, so it cannot use this answer. "
        + "The write remains parked. Check UCPath, then choose Mark as failed.");
    }
    assert.deepEqual(parkedSaveOf(h.database, runId), before);
    assertUntouched();
  });

  it("refuses in plain words when the workflow contract changed too", async () => {
    const { h, runId, answer, assertUntouched } = await parkedHire();
    const before = parkedSaveOf(h.database, runId);
    h.setRepositoryView(repositories => ({ ...repositories, runs: { ...repositories.runs, get: id => {
      const run = repositories.runs.get(id);
      return run === undefined ? undefined : { ...run, envelope: { ...run.envelope, contractFingerprint: OTHER_FINGERPRINT } };
    } } }));
    const result = answer("Saved");
    h.setRepositoryView(undefined);
    assert.ok(result.state === "rejected" && result.code === "invalid-state");
    assert.deepEqual(parkedSaveOf(h.database, runId), before);
    assertUntouched();
  });
});
