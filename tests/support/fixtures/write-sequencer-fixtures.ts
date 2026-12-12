import { fixtureDuoCeremonyGates } from "../helpers/duo-ceremony-fixtures.js";
import type { DuoCeremonyGateFactory } from "../../../src/backend/runtime/gates/duo-ceremony-gate.js";
import { z } from "zod";
import { defineWorkerSessionProvider } from "../../../src/workflow-kit/session.js";
import { defineBrowserStore, defineTaskStoreRegistry, declareDriverFor, type TaskStoreRegistry } from "../../../src/workflow-kit/task-registry.js";
import { defineTask } from "../../../src/workflow-kit/task.js";
import type { TestClock } from "../../../src/rules/time/clock.js";
import { EidSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import type { MutationCapability } from "../../../src/models/ui/driver.js";
import { WorkerSessionManager, type WorkerSessionManagerOptions } from "../../../src/backend/runtime/workers/worker-sessions.js";
import { assertSequencerMintedMutationCapability } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { recordBrowserAction } from "../../../src/backend/systems/browser-shared/action-notes.js";
import { FIXTURE_SESSION_ACQUIRE_MS, ManualScheduler, recordingLogger, sessionFactoryHarness, type SessionFactoryHarness } from "../helpers/phase1f-executor-harness.js";

import { WRITE_FIXTURE_EID, WRITE_FIXTURE_SCENARIO, WRITE_FIXTURE_STAGED_STATE, WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_WORKER_ID, WRITE_FIXTURE_SECRET_CANARY, WriteFixtureProofSchema, ProbeOutputSchema, WriteFixtureProbe, WriteFixturePrepare, WriteFixtureCommit, WriteFixtureVerify, WriteFixtureSaveCommit, WRITE_FIXTURE_NOW } from "./write-sequencer-contracts.js";

export {
  WRITE_FIXTURE_EID, WRITE_FIXTURE_KEY, WRITE_FIXTURE_KEY_DIGEST, WRITE_FIXTURE_SCENARIO,
  WRITE_FIXTURE_OBSERVATION, WRITE_FIXTURE_STAGED_STATE, WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_NODE_ID,
  WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_WORKER_ID, WRITE_FIXTURE_FINGERPRINT,
  WRITE_FIXTURE_SECRET_CANARY, WriteFixtureProofSchema, ambiguousProbeVerdict, unknownProbeVerdict,
  absentProbeEvidence, WriteFixtureProbe, WriteFixturePrepare, WriteFixtureCommit,
  WRITE_FIXTURE_IMPL_FINGERPRINT, WriteFixtureVerify, WriteFixtureSaveCommit, WRITE_FIXTURE_TASK_IDS,
  WRITE_FIXTURE_NOW,
} from "./write-sequencer-contracts.js";

export {
  writeFixtureDescriptor, writeFixtureTraversalDescriptor, writeFixtureOmittableDescriptor,
  writeFixtureMemoDescriptor, writeFixtureDocumentDescriptor, writeFixtureParallelDescriptor,
  writeFixtureDescriptorWithoutDryRunArm, defineAuthoredDryRunDescriptor, writeFixtureSaveDescriptor,
  WRITE_FIXTURE_MOVED_FINGERPRINT, WRITE_FIXTURE_MOVED_EID, writeFixtureDescriptorAfterUnrelatedEdit,
  writeFixtureDescriptorWithMovedKey, writeFixtureDescriptorWithMovedKeySameContract,
  writeFixtureDescriptorWithDependencyAfterUnrelatedEdit, writeFixtureDescriptorAtVersion2,
  writeFixtureSaveDescriptorAfterUnrelatedEdit, writeFixtureTransactionNode, writeFixtureQueuedRun,
} from "./write-sequencer-descriptors.js";

export interface WriteFixtureDriver {
  readonly system: "ucpath";
  read(id: string): Promise<string>;
  prepare(id: string): Promise<{ filled: true }>;
  commit(id: string, capability: MutationCapability): Promise<{ clicked: true }>;
}

export interface WriteFixtureWorld {
  readonly events: string[];
  readonly probeResults: unknown[];
  readonly verifyResults: unknown[];
  subjectEid: string;
  commitOutput: unknown;
  commitThrows?: Error;
  commitRecordsBeforeClick: boolean;
  onCommitClick?: () => void;
  afterCommitClickBeforeTaskSettlement?: () => Promise<void>;
  onSubjectRead?: () => void;
  lastCapability?: MutationCapability;
  onPrepare?: () => void;
  onRead?: () => void;
  prepareSteps?: (captureScreenshot: () => Promise<void>) => Promise<void>;
  omitDriverRead: boolean;
  subjectReadThrows?: Error;
  probeThrowsAfterRecord?: Error;
  probeWait?: Promise<void>;
  closeThrows?: Error;
  recordUndeclaredProbeField: boolean;
  recordUndeclaredCommitField: boolean;
}

export function createWriteFixtureWorld(): WriteFixtureWorld {
  return {
    events: [],
    probeResults: [],
    verifyResults: [],
    subjectEid: WRITE_FIXTURE_EID,
    commitOutput: { transactionId: "T123456" },
    commitRecordsBeforeClick: false,
    omitDriverRead: false,
    recordUndeclaredProbeField: false,
    recordUndeclaredCommitField: false,
  };
}

export const writeFixtureDriverDeclaration = declareDriverFor<WriteFixtureDriver>()("ucpath", "semantic-ready");
const writeFixtureSession = defineWorkerSessionProvider("ucpath");

function createFixtureDriver(world: WriteFixtureWorld): WriteFixtureDriver {
  const read = async (id: string): Promise<string> => {
    world.events.push(`subject-read:${id}`);
    world.onSubjectRead?.();
    if (world.subjectReadThrows !== undefined) throw world.subjectReadThrows;
    return world.subjectEid;
  };
  const commit = async (id: string, capability: MutationCapability): Promise<{ clicked: true }> => {
    assertSequencerMintedMutationCapability(capability);
    world.lastCapability = capability;
    world.onCommitClick?.();
    world.events.push(`commit-click:${id}`);
    recordBrowserAction("clicked", id);
    return { clicked: true };
  };
  const prepare = async (id: string): Promise<{ filled: true }> => {
    recordBrowserAction("typed", id, WRITE_FIXTURE_EID);
    return { filled: true };
  };

  if (world.omitDriverRead) return { system: "ucpath", prepare, commit } as WriteFixtureDriver;
  return { system: "ucpath", read, prepare, commit };
}

type CommitContract = Omit<typeof WriteFixtureCommit, "input"> & {
  readonly input: z.ZodType<{ eid: z.output<typeof EidSchema>; memo?: string | undefined }>;
};

export function buildWriteFixtureRegistry(world: WriteFixtureWorld, commitContract: CommitContract = WriteFixtureCommit): TaskStoreRegistry {
  const probe = probeTask(world);
  const prepare = prepareTask(world);
  const commit = commitTask(world, commitContract);
  const saveCommit = saveTask(world);
  const verify = verifyTask(world);
  const store = defineBrowserStore("ucpath", writeFixtureDriverDeclaration, writeFixtureSession, {
    readWriteFixtureProbe: probe,
    fillWriteFixture: prepare,
    submitWriteFixture: commit,
    saveWriteFixture: saveCommit,
    readWriteFixtureVerify: verify,
  });
  const corpus = {
    scenarioIds: [WRITE_FIXTURE_SCENARIO],
    tasks: [
      WriteFixtureProbe, WriteFixturePrepare, WriteFixtureCommit,
      WriteFixtureSaveCommit, WriteFixtureVerify,
    ].map(({ id, effect }) => ({ id, effect })),
  };
  return defineTaskStoreRegistry([store], corpus);
}

function probeTask(world: WriteFixtureWorld) {
  return defineTask(writeFixtureDriverDeclaration, WriteFixtureProbe, {
    sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
    async run({ input, ctx }) {
      world.events.push("probe");
      await world.probeWait;
      const next = world.probeResults.shift();
      if (next === undefined) {
        throw new Error("write fixture probe was invoked with no queued result; the test under-provisioned it");
      }
      if (next instanceof Error) throw next;
      const verdict = ProbeOutputSchema.parse(next);
      ctx.recordData([
        { direction: "read", field: "state", value: verdict.state },
        { direction: "read", field: "eid", value: input.eid },
        { direction: "read", field: "secretCanary", value: WRITE_FIXTURE_SECRET_CANARY },
      ]);
      if (world.recordUndeclaredProbeField) {
        ctx.recordData({ direction: "read", field: "undeclaredProbeField", value: "must-refuse" });
      }
      if (world.probeThrowsAfterRecord !== undefined) throw world.probeThrowsAfterRecord;
      return verdict;
    },
  });
}

function prepareTask(world: WriteFixtureWorld) {
  return defineTask(writeFixtureDriverDeclaration, WriteFixturePrepare, {
    sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
    async run({ ctx }) {
      world.events.push("prepare");
      world.onPrepare?.();
      await ctx.driver.prepare("ucpath.write-fixture.eid-input");
      await world.prepareSteps?.(ctx.captureScreenshot);
      const staged = { staged: true as const, stagedPageState: WRITE_FIXTURE_STAGED_STATE };
      ctx.recordData([
        { direction: "write", field: "staged", value: staged.staged },
        { direction: "read", field: "stagedPageState", value: staged.stagedPageState },
      ]);
      return staged;
    },
  });
}

function commitTask(world: WriteFixtureWorld, commitContract: CommitContract) {
  return defineTask(writeFixtureDriverDeclaration, commitContract, {
    sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
    async run({ ctx }) {
      if (world.commitThrows !== undefined) throw world.commitThrows;
      if (world.commitRecordsBeforeClick) {
        ctx.recordData({ direction: "read", field: "preClickPageState", value: "ready-to-submit" });
      }
      await ctx.driver.commit("ucpath.write-fixture.save-submit", ctx.mutation);
      await world.afterCommitClickBeforeTaskSettlement?.();
      const proof = WriteFixtureProofSchema.parse(world.commitOutput);
      ctx.recordData({ direction: "write", field: "transactionId", value: proof.transactionId });
      if (world.recordUndeclaredCommitField) {
        ctx.recordData({ direction: "read", field: "undeclaredCommitField", value: "RAW_UNDECLARED_COMMIT" });
      }
      return proof;
    },
  });
}

function saveTask(world: WriteFixtureWorld) {
  return defineTask(writeFixtureDriverDeclaration, WriteFixtureSaveCommit, {
    sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
    async run({ ctx }) {
      if (world.commitThrows !== undefined) throw world.commitThrows;
      if (world.commitRecordsBeforeClick) {
        ctx.recordData({ direction: "read", field: "preClickPageState", value: "ready-to-submit" });
      }
      await ctx.driver.commit("ucpath.write-fixture.save", ctx.mutation);
      await world.afterCommitClickBeforeTaskSettlement?.();
      const proof = WriteFixtureProofSchema.parse(world.commitOutput);
      ctx.recordData({ direction: "write", field: "transactionId", value: proof.transactionId });
      if (world.recordUndeclaredCommitField) {
        ctx.recordData({ direction: "read", field: "undeclaredCommitField", value: "RAW_UNDECLARED_COMMIT" });
      }
      return proof;
    },
  });
}

function verifyTask(world: WriteFixtureWorld) {
  return defineTask(writeFixtureDriverDeclaration, WriteFixtureVerify, {
    sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
    async run({ input, ctx }) {
      world.events.push("verify");
      const next = world.verifyResults.shift();
      if (next === undefined) {
        throw new Error("write fixture verify was invoked with no queued result; the test under-provisioned it");
      }
      if (next instanceof Error) throw next;
      const verdict = ProbeOutputSchema.parse(next);
      ctx.recordData([
        { direction: "read", field: "state", value: verdict.state },
        { direction: "read", field: "eid", value: input.eid },
      ]);
      return verdict;
    },
  });
}

export function writeFixtureSessions(world: WriteFixtureWorld): SessionFactoryHarness {
  const harness = sessionFactoryHarness({ ucpath: () => createFixtureDriver(world) });
  return { ...harness, factory: { ...harness.factory, open: async input => {
    const resource = await harness.factory.open(input);
    return { ...resource, close: async closeInput => {
      if (world.closeThrows !== undefined) throw world.closeThrows;
      return resource.close(closeInput);
    }, screenshot: async () => ({ state: "available" as const, sessionId: resource.sessionId,
      pageVersion: 1, observedAt: WRITE_FIXTURE_NOW, bytes: new Uint8Array([137, 80, 78, 71]), width: 1280, height: 720 }) };
  } } };
}

export async function writeFixtureSessionManager(
  harness: SessionFactoryHarness,
  registry: TaskStoreRegistry,
  clock: TestClock,
  { duoCeremony, browserScreenshotCapture }: {
    duoCeremony?: DuoCeremonyGateFactory;
    browserScreenshotCapture?: WorkerSessionManagerOptions["browserScreenshotCapture"];
  } = {},
): Promise<WorkerSessionManager> {
  duoCeremony ??= await fixtureDuoCeremonyGates(clock);
  return new WorkerSessionManager({
    workerId: WorkerIdSchema.parse(WRITE_FIXTURE_WORKER_ID),
    workflowId: WorkflowIdSchema.parse(WRITE_FIXTURE_WORKFLOW_ID),
    stores: registry,
    browserScreenshotCapture: browserScreenshotCapture ?? { capture: async () => undefined },
    factory: harness.factory,
    clock,
    scheduler: new ManualScheduler(clock),
    acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
    duoCeremony,
  });
}

export { recordingLogger };
