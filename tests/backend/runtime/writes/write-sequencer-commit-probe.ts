import type { WriteSequencerContext } from "../../../../src/backend/runtime/execution/run-execution-write.js";
import { withBoundRunConfigFingerprint } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { createWriteSequencer, type WriteSequencerHooks } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { type RunRecord } from "../../../../src/models/run/record.js";
import { defineWorkerSessionProvider } from "../../../../src/workflow-kit/session.js";
import { defineBrowserStore, defineTaskStoreRegistry } from "../../../../src/workflow-kit/task-registry.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { type MutationCapability } from "../../../../src/models/ui/driver.js";
import type { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { recordingLogger } from "../../../support/helpers/phase1f-executor-harness.js";
import { testRunLifecycle } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { buildWriteFixtureRegistry, writeFixtureDriverDeclaration, type WriteFixtureDriver } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { WriteFixtureCommit, WriteFixtureProofSchema, WriteFixtureSaveCommit } from "../../../support/fixtures/write-sequencer-contracts.js";

type Harness = Awaited<ReturnType<ReturnType<typeof createWriteSequencerTestWorld>["harness"]>>;

interface CommitCtx {
  readonly signal: AbortSignal;
  readonly driver: WriteFixtureDriver;
  readonly mutation: MutationCapability;
  recordData(point: { direction: "write"; field: string; value: string }): void;
}

export function createCommitProbe() {
  return {
    calls: 0,
    signalAbortedAfterHook: undefined as boolean | undefined,
    afterClick: undefined as (() => Promise<void> | void) | undefined,
    captureBoundaries: [] as (string | undefined)[],
  };
}
export type CommitProbe = ReturnType<typeof createCommitProbe>;

async function commitBody(h: Harness, probe: CommitProbe, ctx: CommitCtx) {
  probe.calls += 1;
  await ctx.driver.commit("ucpath.write-fixture.save-submit", ctx.mutation);
  await probe.afterClick?.();
  probe.signalAbortedAfterHook = ctx.signal.aborted;
  const proof = WriteFixtureProofSchema.parse(h.world.commitOutput);
  ctx.recordData({ direction: "write", field: "transactionId", value: proof.transactionId });
  return proof;
}

const sessionProvider = defineWorkerSessionProvider("ucpath");

function probingRegistry(h: Harness, probe: CommitProbe) {
  const base = buildWriteFixtureRegistry(h.world);
  const sessions = [{ system: "ucpath", access: "transaction", session: "reuse-worker" }] as const;
  const replacements = {
    submitWriteFixture: defineTask(writeFixtureDriverDeclaration, WriteFixtureCommit, {
      sessions, async run({ ctx }) { return commitBody(h, probe, ctx); },
    }),
    saveWriteFixture: defineTask(writeFixtureDriverDeclaration, WriteFixtureSaveCommit, {
      sessions, async run({ ctx }) { return commitBody(h, probe, ctx); },
    }),
  };
  const stores = base.stores.map((store) => {
    if (store.namespace !== "ucpath") return store;
    const tasks = (store as unknown as { tasks: Record<string, never> }).tasks;
    return defineBrowserStore("ucpath", writeFixtureDriverDeclaration, sessionProvider,
      { ...tasks, ...replacements } as unknown as Record<string, never>);
  });
  return defineTaskStoreRegistry(stores, base.corpus);
}

export function probingSequencer(h: Harness, probe: CommitProbe, hooks?: WriteSequencerHooks) {
  const stores = probingRegistry(h, probe);
  const sequencer = createWriteSequencer({
    lifecycle: testRunLifecycle(h.database, h.clock), stores, authority: h.database, sessions: h.manager,
    emitter: h.emitter.emitter, clock: h.clock, ids: h.ids, scheduler: h.scheduler, taskDeadlineMs: 60_000,
    operator: "local-operator", log: recordingLogger().log, ...(hooks === undefined ? {} : { hooks }),
  });
  const bound = <Result>(run: RunRecord, work: () => Promise<Result>): Promise<Result> =>
    withBoundRunConfigFingerprint(h.manager, run.envelope.configFingerprint, work, { browserMode: "headless",
      screenshotContext: { runId: run.envelope.runId, descriptorFingerprint: run.envelope.contractFingerprint } });
  return {
    stores,
    sequencer,
    bound,
    execute: (context: WriteSequencerContext) => bound(context.run, () => sequencer.executeTransaction(context)),
  };
}
