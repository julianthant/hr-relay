import { WorkerPreflightRefusalSchema } from "../../../../src/models/preflight/preflight-contract.js";
import { once } from "node:events";
import type { ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { z } from "zod";
import { type createBoundProfileFixture } from "../admission-fixture.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { startLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { createWorkerLogReceiver } from "../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { WorkerLogMessageSchema } from "../../../../src/backend/runtime/workers/worker-messages.js";
import { readSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import assert from "node:assert/strict";
import { type TestClock } from "../../../../src/rules/time/clock.js";
import { WORKFLOW_ID } from "../../fixtures/phase1f-run-fixtures.js";
import { admitFixtureSlot } from "../../fixtures/run-lifecycle-fixtures.js";

type Fixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;

type WorkerPorts = {
  open: (root: string, clock: TestClock) => AuthorityDatabase;
  spawnWorker: (repoRoot: string, index: number, clock: TestClock, port: number) => ChildProcess;
};

function workerGroup() {
  const children: ChildProcess[] = [], exits: Promise<unknown[]>[] = [], closes: Promise<unknown[]>[] = [];
  const replies: Promise<{ state: "ready" | "report" | "failed"; detail: string }>[] = [];
  const diagnosticCodes: Set<string>[] = [];
  const message = z.strictObject({ state: z.enum(["ready", "report", "failed"]), detail: z.string() });
  return { children, exits, closes, replies, diagnosticCodes, message };
}

async function launchWorkers(
  group: ReturnType<typeof workerGroup>,
  input: { repoRoot: string; clock: TestClock; fixture: Fixture },
  logWriter: ReturnType<typeof startLogWriter>,
  spawnWorker: WorkerPorts["spawnWorker"],
) {
  const { children, exits, closes, replies, diagnosticCodes, message } = group;
  const { repoRoot, clock, fixture } = input;
  const lifetimeLock = fixture.lifetime;
  for (const index of [1, 2, 3]) {
    const child = spawnWorker(repoRoot, index, clock, lifetimeLock.port);
    children.push(child);
    const codes = new Set<string>();
    diagnosticCodes.push(codes);
    closes.push(once(child, "close"));
    const exited = once(child, "exit"); exits.push(exited);
    const awaitingReady = Promise.race([once(child, "message"), exited.then(() => { throw new Error("worker fixture exited before ready"); })]);
    await lifetimeLock.share(child);
    const ready = message.parse((await awaitingReady)[0]);
    assert.equal(ready.state, "ready");
    assert.equal(z.strictObject({ pid: z.number().int().positive() }).parse(JSON.parse(ready.detail)).pid, child.pid);
    const result = Promise.withResolvers<z.infer<typeof message>>();
    const receiver = createWorkerLogReceiver(logWriter, reply => { if (child.connected) child.send(reply); }, result.reject);
    child.on("message", (raw: unknown) => {
      if (typeof raw === "object" && raw !== null && "kind" in raw && raw.kind === "worker-ready") child.send({ kind: "worker-log-enabled" });
      const log = WorkerLogMessageSchema.safeParse(raw);
      if (log.success) {
        if (log.data.kind === "worker-log-append" && log.data.record.payload.kind === "debug") {
          const { code } = log.data.record.payload.event;
          if (code !== undefined) codes.add(code);
        }
        receiver.receive(log.data);
      }
      const terminal = message.safeParse(raw);
      if (terminal.success) result.resolve(terminal.data);
    });
    replies.push(Promise.race([result.promise, exited.then(() => { throw new Error("worker fixture exited before report"); })]));
  }
  for (const child of children) child.send("run");
}

async function closeWorkers(
  { children, exits, closes }: ReturnType<typeof workerGroup>,
  logWriter: ReturnType<typeof startLogWriter>,
  failure: () => unknown,
) {
  const cleanupFailures: unknown[] = [];
  for (const [index, child] of children.entries()) {
    try {
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exits[index]; }
      await closes[index];
    } catch (error) { cleanupFailures.push(error); }
  }
  try { await logWriter.close(); } catch (error) { cleanupFailures.push(error); }
  const cause = failure();
  if (cause !== undefined || cleanupFailures.length > 0) throw new AggregateError([...(cause === undefined ? [] : [cause]), ...cleanupFailures], "worker fixture children failed");
}

export async function runConcurrentWorkers(
  repoRoot: string, clock: TestClock, fixture: Fixture, { open, spawnWorker }: WorkerPorts,
) {
  const group = workerGroup();
  const { children, exits, closes, replies, diagnosticCodes } = group;
  const expected = statSync(fixture.path), database = open(repoRoot, clock);
  using _controllerDatabase = { [Symbol.dispose]: () => database.close() };
  const active = database.authority.runtimeConfig.get(); assert.ok(active);
  const settingsRevision = readSettings(database.authority).revision;
  database.withAuthorityTransaction(repositories => { for (const index of [1, 2, 3]) admitFixtureSlot(repositories, WORKFLOW_ID, index, clock.now().toISOString()); });
  assert.ok(statSync(fixture.path + "-wal").size > 32);
  const report = z.strictObject({ pid: z.number().int().positive(), profileId: z.uuid(), databaseIdentity: z.string(),
    device: z.number(), inode: z.number(), configFingerprint: z.string(), settingsRevision: z.number().int().positive(),
    workerId: z.string(), outcomes: z.array(z.string()), closure: z.literal("proved"), stopped: z.string(),
    loadedParsers: z.array(z.string()), preflightFailure: WorkerPreflightRefusalSchema.pick({ code: true, reason: true }).extend({ phase: z.enum(["boot", "claim"]) }).optional() });
  let failure: unknown;
  let reports: z.infer<typeof report>[] = [];
  const logWriter = startLogWriter({ statePath: fixture.path, root: fixture.stateRoot, onFault: error => { failure ??= error; } });
  try {
    await logWriter.ready;
    await launchWorkers(group, { repoRoot, clock, fixture }, logWriter, spawnWorker);
    reports = await Promise.all(replies.map(async (reply, index) => {
      const result = await reply; assert.equal(result.state, "report", result.detail);
      const value = report.parse(JSON.parse(result.detail));
      const codes = [...diagnosticCodes[index] ?? []].join(", ");
      assert.equal(value.stopped, "idle", `Worker ${index + 1} stopped as ${value.stopped} with diagnostics ${codes}: ${JSON.stringify(value.preflightFailure)}`);
      assert.equal(value.pid, children[index]?.pid); assert.equal(value.profileId, fixture.admission.profileBinding.profileId);
      assert.equal(value.databaseIdentity, AuthorityDatabase.stopped.sourceDatabaseIdentity(fixture.admission.upgrade.authorityBackupExpectedSource()));
      assert.equal(value.device, expected.dev); assert.equal(value.inode, expected.ino);
      assert.equal(value.configFingerprint, active.configFingerprint); assert.equal(value.settingsRevision, settingsRevision);
      return value;
    }));
    assert.equal(new Set(reports.map(value => value.pid)).size, 3);
    for (const exit of exits) assert.deepEqual(await exit, [0, null]);
    for (const close of closes) assert.deepEqual(await close, [0, null]);
  } catch (error) { failure = error; }
  await closeWorkers(group, logWriter, () => failure);
  return reports;
}
