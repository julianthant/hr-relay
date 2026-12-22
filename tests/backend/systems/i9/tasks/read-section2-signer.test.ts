import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createI9Driver } from "../../../../../src/backend/systems/i9/driver/interpreter.js";
import { createDeterministicI9Driver } from "../../../../../src/backend/systems/i9/driver/fake.js";
import { readSection2SignerTask } from "../../../../../src/backend/systems/i9/tasks/read-section2-signer.js";
import { createTaskProvenanceCollector } from "../../../../../src/backend/runs/provenance/task-provenance.js";
import { redactObservedDataPoints } from "../../../../../src/backend/logs/observed-data.js";
import { I9LookupError, I9ReadSection2Signer, type I9SignerOutput } from "../../../../../src/models/systems/i9/read-section2-signer.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { TaskError } from "../../../../../src/workflow-kit/errors.js";
import { taskFailer } from "../../../../../src/workflow-kit/task.js";
import { compileWorkflow } from "../../../../../src/workflow-kit/workflow-definition.js";
import { i9LookupWorkflow } from "../../../../../src/workflows/i9-lookup/workflow.js";
import { fakeI9Page, i9SearchRow } from "../../../../support/helpers/browser/fake-i9-page.js";

const log = { debug: () => undefined, info: () => undefined, warn: () => undefined };
const input = I9ReadSection2Signer.input.parse({ lastName: "Example", firstName: "Person", signerReadVersion: 2 });
const descriptor = compileWorkflow(i9LookupWorkflow).descriptor;

describe("I-9 signer task", () => {
  it("records every output leaf through the executor provenance collector for every status", async () => {
    const record = { profileId: "900001", i9Id: "900002" };
    const lookups: readonly I9SignerOutput[] = [
      { i9Status: "signed", signerName: "Example Representative", ...record },
      { i9Status: "unsigned", signerName: "", ...record },
      { i9Status: "unsigned", signerName: "" },
      { i9Status: "not-found", signerName: "" },
      { i9Status: "unable-to-access", signerName: "" },
      { i9Status: "historical", signerName: "", ...record },
    ];
    for (const lookup of lookups) {
      const collector = createTaskProvenanceCollector({
        descriptor, execution: { runId: "aaaaaaaa-0001-4000-8000-000100000000", traceId: "il-190000-aaaa", attempt: 1, workflowId: descriptor.id, nodeId: "lookup-source", taskId: I9ReadSection2Signer.id },
        upstreamEvidence: { checkpoints: [] }, clock: manualClock(new Date("2026-11-01T12:00:00Z")),
        onRecord: batch => { redactObservedDataPoints(I9ReadSection2Signer.id, batch.points); },
      });
      let screenshots = 0;
      const output = await readSection2SignerTask.impl.run({ input, ctx: {
        driver: createDeterministicI9Driver({ lookup, now: "2026-11-01T12:00:00.000Z" }), signal: new AbortController().signal, log,
        fail: (_code, message): never => { throw new Error(message); }, recordData: collector.recordData,
        captureScreenshot: async () => { screenshots++; },
      } });
      const proof = collector.finalizeRead(output);
      assert.deepEqual(proof.provenance.map(fact => fact.path).sort(), Object.keys(output).sort());
      assert.equal(screenshots, 1);
    }
  });

  it("emits named failures instead of unsigned or not-found on broken and ambiguous reads", async () => {
    for (const [options, code] of [
      [{ missingAudit: true }, "I9_LOOKUP_FAILED"],
      [{ signedRows: 0 }, "I9_AUDIT_INCONCLUSIVE"],
      [{ signedRows: 1 }, "I9_AUDIT_INCONCLUSIVE"],
      [{ signedRows: 2 }, "I9_AUDIT_INCONCLUSIVE"],
      [{ rows: [i9SearchRow({ nextAction: "Complete Section 2" })] }, "I9_SEARCH_INCOMPLETE_RECORD"],
      [{ rows: [i9SearchRow(), i9SearchRow({ profileId: "900003" })] }, "I9_LOOKUP_AMBIGUOUS"],
    ] as const) {
      const { page } = fakeI9Page(options);
      const points: unknown[] = [];
      await assert.rejects(readSection2SignerTask.impl.run({ input, ctx: {
        driver: createI9Driver(() => undefined, page), signal: new AbortController().signal, log,
        fail: failureCode => { throw new Error(failureCode); }, recordData: point => { points.push(point); }, captureScreenshot: async () => undefined,
      } }), new RegExp(code));
      assert.deepEqual(points, []);
    }
  });

  it.each([
    { scenario: "blank-only", rows: [i9SearchRow({ nextAction: "" })] },
    { scenario: "blank and incomplete", rows: [i9SearchRow({ nextAction: "" }), i9SearchRow({ nextAction: "Complete Section 1", i9Id: "" })] },
  ])("stops a $scenario search before summary navigation or signer evidence", async ({ rows }) => {
    const { page, actions } = fakeI9Page({ rows });
    const points: unknown[] = [];
    let screenshots = 0;
    await assert.rejects(readSection2SignerTask.impl.run({ input, ctx: {
      driver: createI9Driver(() => undefined, page), signal: new AbortController().signal, log,
      fail: taskFailer(I9ReadSection2Signer),
      recordData: point => { points.push(point); }, captureScreenshot: async () => { screenshots++; },
    } }), (error: unknown) => error instanceof TaskError && error.code === "I9_LOOKUP_FAILED"
      && error.cause instanceof I9LookupError && error.cause.cause instanceof Error
      && error.cause.cause.message === "i9-search-no-eligible-next-action");
    assert.deepEqual(points, []);
    assert.equal(screenshots, 0);
    assert.deepEqual(actions, [
      "goto:https://wwwe.i9complete.com", "click:options", "wait:dialog:visible", "click:clear",
      "wait:rows:hidden", "wait:empty:hidden", "click:search", "wait:settled:visible",
    ]);
  });

  it.each(["lease revoked", "task cancelled"] as const)("discards late audit evidence when %s", async reason => {
    const waiting = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    const stop = new Error(reason);
    const abort = new AbortController();
    let active = true;
    const { page, actions } = fakeI9Page({ onAuditWait: () => {
      waiting.resolve();
      return late.promise;
    } });
    const driver = createI9Driver(() => { if (!active) throw stop; }, page);
    const effects: string[] = [];
    const read = readSection2SignerTask.impl.run({ input, ctx: { driver, signal: abort.signal, log,
      fail: (code, _message, options) => {
        effects.push(code);
        const cause = options?.cause;
        if (cause instanceof Error) throw cause;
        throw new Error(code);
      },
      recordData: () => { effects.push("record"); }, captureScreenshot: async () => { effects.push("capture"); },
    } });
    const settled = () => "settled";
    assert.equal(await Promise.race([waiting.promise.then(() => "waiting"), read.then(settled, settled)]), "waiting");
    if (reason === "task cancelled") abort.abort(stop);
    active = false;
    late.resolve();
    await assert.rejects(read, stop);
    assert.equal(actions.includes("count:signed"), false);
    assert.deepEqual(effects, reason === "task cancelled" ? [] : ["I9_LOOKUP_FAILED"]);
  });

  it("rejects a driver result that returns successfully after task cancellation", async () => {
    const abort = new AbortController();
    const late = Promise.withResolvers<I9SignerOutput>();
    const base = createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, now: "2026-11-01T12:00:00.000Z" });
    const read = readSection2SignerTask.impl.run({ input, ctx: {
      driver: { ...base, readSection2Signer: () => late.promise }, signal: abort.signal, log,
      fail: code => { throw new Error(code); },
      recordData: () => assert.fail("recorded a late result"), captureScreenshot: async () => assert.fail("captured a late result"),
    } });
    const stop = new Error("task cancelled");
    const rejected = assert.rejects(read, stop);
    abort.abort(stop);
    late.resolve({ i9Status: "historical", signerName: "", profileId: "900001", i9Id: "900002" });
    await rejected;
  });
});
