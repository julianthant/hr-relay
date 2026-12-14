import type { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import assert from "node:assert/strict";
import { RunRecordSchema, runClaim, type RunRecord } from "../../../../src/models/run/record.js";
import { UUID_6, HASH_C, LATER } from "../../fixtures/phase1c-contract-fixtures.js";
import { on, once } from "node:events";
import { z } from "zod";

type ChildProcess = Parameters<RuntimeLifetimeLock["share"]>[0];

const RaceEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.enum(["ready", "reserved"]) }),
  z.strictObject({ type: z.literal("error"), message: z.string() }),
  z.strictObject({ type: z.literal("result"), outcome: z.discriminatedUnion("state", [
    z.strictObject({ state: z.enum(["applied", "applied-already"]), run: RunRecordSchema }),
    z.strictObject({ state: z.literal("refused"), refusal: z.strictObject({ reason: z.enum(["none-eligible", "lost"]) }) }),
  ]) }),
]);

function startRaceWorker(worker: ChildProcess) {
  const events = on(worker, "message");
  const closed = once(worker, "close").then(values => ({ values }), (error: unknown) => ({ error }));
  return { worker, events, closed };
}

type RaceWorker = ReturnType<typeof startRaceWorker>;

function raceCommands({ worker, events, closed }: RaceWorker) {
  let released = false;
  const connection = {
    pid: worker.pid,
    run: () => { worker.send("run"); },
    terminalFailure: (request: ReturnType<typeof failureTerminalRequest>) => {
      worker.send({ type: "terminal-failure", request: { commandId: request.commandId, terminal: request.terminal } });
    },
    release: async () => {
      if (released || worker.exitCode !== null || worker.signalCode !== null) return;
      const input = worker.stdin;
      if (input === null) throw new Error("race worker release pipe missing");
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error): void => { reject(error); };
        input.once("error", failed);
        input.write(Buffer.from([1]), error => {
          if (error !== null && error !== undefined) reject(error);
          else { input.removeListener("error", failed); resolve(); }
        });
      });
      released = true;
    },
    close: () => closeWorker({ worker, events, closed }),
    next: async () => {
      const event = await events.next();
      if (event.done) throw new Error("race worker ended before its expected event");
      return RaceEventSchema.parse(event.value[0]);
    },
  };
  return connection;
}

async function closeWorker({ worker, events, closed }: RaceWorker) {
  try {
    if (worker.exitCode !== null || worker.signalCode !== null) throw new Error("race worker exited before close");
    worker.send("close");
    const result = await closed;
    if ("error" in result) throw result.error;
    const [code, signal] = z.tuple([z.number().int().nullable(), z.string().nullable()]).parse(result.values);
    assert.equal(code, 0, "race worker close failed"); assert.equal(signal, null, "race worker close failed");
  } catch (error) {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    const cleanup = await closed;
    if ("error" in cleanup) throw new AggregateError([error, cleanup.error], "race worker and owned process closure failed", { cause: error });
    throw error;
  } finally {
    const closeEvents = events.return?.bind(events);
    assert.ok(closeEvents, "race worker message iterator must support close");
    await closeEvents();
  }
}

export async function connectRaceWorker(worker: ChildProcess, data: Parameters<ChildProcess["send"]>[0], lifetime: RuntimeLifetimeLock) {
  const session = startRaceWorker(worker);
  const { events, closed } = session;
  const connection = raceCommands(session);
  try {
    await lifetime.share(worker);
    const inherited = await events.next();
    assert.equal(inherited.done, false);
    assert.deepEqual(inherited.value?.[0], { type: "inherited" });
    worker.send(data);
    return { ...connection, ready: await connection.next() };
  } catch (error) {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    const cleanup = await closed;
    if ("error" in cleanup) throw new AggregateError([error, cleanup.error], "race fixture startup and owned process closure failed", { cause: error });
    await events.return?.();
    throw error;
  }
}

export async function closeRaceConnections(connections: Awaited<ReturnType<typeof connectRaceWorker>>[]) {
  const released = await Promise.allSettled(connections.map(connection => connection.release()));
  const closed = await Promise.allSettled(connections.map(connection => connection.close()));
  const failures = [...released, ...closed].flatMap(result => {
    if (result.status !== "rejected") return [];
    const failure: unknown = result.reason;
    return [failure];
  });
  if (failures.length !== 0) throw new AggregateError(failures, "race fixture process closure failed", { cause: failures[0] });
}

export function failureTerminalRequest(run: RunRecord, commandId: string) {
  const claim = runClaim(run); assert.ok(claim);
  return {
    kind: "failure" as const,
    commandId,
    terminal: {
      failure: {
        failureId: UUID_6,
        fingerprint: HASH_C,
        runId: run.envelope.runId,
        traceId: run.envelope.traceId,
        attempt: run.envelope.attempt,
        workflowId: run.envelope.workflow,
        nodeId: "crm-dates",
        taskId: "crm/read-onboarding-dates",
        code: "CRM_UNAVAILABLE",
        summary: "CRM onboarding dates were unavailable",
        transient: true,
        writeState: "not-attempted",
        causeChain: [{
          code: "CRM_UNAVAILABLE",
          summary: "CRM returned an unavailable response",
          role: "primary",
          transient: true,
        }],
        remediation: [{ kind: "retry-when-served", message: "Retry after CRM is available" }],
        occurredAt: LATER,
      },
      authorization: {
        kind: "failed" as const,
        runId: run.envelope.runId,
        workflowId: run.envelope.workflow,
        attempt: run.envelope.attempt,
        descriptorVersion: run.envelope.descriptorVersion,
        contractFingerprint: run.envelope.contractFingerprint,
        expectedVersion: run.version,
        claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
        authorizedAt: LATER,
        failureId: UUID_6,
      },
    },
  };
}
