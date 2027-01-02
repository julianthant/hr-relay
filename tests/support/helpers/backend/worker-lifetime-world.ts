import { testProcessImport } from "../../compiled-process.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { atomicWriteCheckpoint } from "../timeline-write-fixture.js";
import { WRITE_INTENT_ATTEMPTING, WRITE_ATTEMPT, ATOMIC_WRITE_COMMIT, LEDGER_PAYLOAD, SPAN_OUTBOX_PAYLOAD } from "../../fixtures/phase1c-contract-fixtures.js";
import { deriveWriteBindingProofDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { writeFenceFixtureInput } from "../write-fence-fixture.js";

import { z } from "zod";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";


import type { createRunRecordServiceTestWorld } from "./run-record-service-world.js";

const ownerLines = new WeakMap<ChildProcess, () => Promise<string>>();
export function readOwnerLine(child: ChildProcess): Promise<string> {
  const existing = ownerLines.get(child);
  if (existing !== undefined) return existing();
  if (child.stdout === null) throw new Error("fence owner has no stdout");
  let pending = "";
  const queue: string[] = [];
  let notify: (() => void) | undefined;
  let terminal: Error | undefined;
  const finish = (error: Error) => { terminal ??= error; notify?.(); };
  child.once("error", error => finish(new Error("fence owner process failed", { cause: error })));
  child.stdout.once("error", error => finish(new Error("fence owner stdout failed", { cause: error })));
  child.stdout.once("end", () => finish(new Error("fence owner closed its channel")));
  child.once("close", () => finish(new Error("fence owner closed its channel")));
  if (child.stdout.readableEnded || child.stdout.destroyed) finish(new Error("fence owner closed its channel"));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    pending += chunk;
    for (let newline = pending.indexOf("\n"); newline !== -1; newline = pending.indexOf("\n")) {
      queue.push(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
    }
    if (queue.length > 0) notify?.();
  });
  const read = async (): Promise<string> => {
    if (notify !== undefined) throw new Error("fence owner already has a pending line read");
    if (queue.length === 0 && terminal === undefined) {
      const wake = Promise.withResolvers<void>();
      const timer = setTimeout(() => wake.reject(new Error("fence owner produced no line")), 15_000);
      notify = () => wake.resolve();
      try { await wake.promise; }
      finally { clearTimeout(timer); notify = undefined; }
    }
    const line = queue.shift();
    if (line === undefined) throw terminal ?? new Error("fence owner produced no line");
    return line;
  };
  ownerLines.set(child, read);
  return read();
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}
export async function ownedWorkerLifetimeFixture(world: ReturnType<typeof createRunRecordServiceTestWorld>, options?: { fenceInOwner?: boolean }) {
  const h = await world.fixture(), children: ChildProcess[] = [];
  const slot = h.database.authority.workerSlots.list()[0];
  if (slot === undefined) throw new Error("missing member");
  const now = h.clock.now().toISOString();
  const owner = async (authorityPath = join(h.root, "state.db"), onSpawn?: (child: ChildProcess) => void) => {
    const child = options?.fenceInOwner === true
      ? spawn(process.execPath, ["--import", testProcessImport(), fileURLToPath(new URL("../../../support/processes/write-fence-owner.ts", import.meta.url)), authorityPath, String(h.lifetime.port)], { stdio: ["pipe", "pipe", "inherit", "ipc"] })
      : spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: {} });
    children.push(child);
    onSpawn?.(child);
    await once(child, "spawn");
    if (options?.fenceInOwner === true) {
      await Promise.all([readOwnerLine(child), h.lifetime.share(child)]);
    }
    if (child.pid === undefined) throw new Error("missing actual child pid");
    return { child, pid: child.pid };
  };
  const old = await owner();
  return { ...h, slot, old, now, owner,
    fence: async (input: unknown) => {
      if (old.child.stdin === null) throw new Error("fence owner has no channel");
      old.child.stdin.write(`${JSON.stringify(input)}\n`);
      const line = await readOwnerLine(old.child);
      const parsed = z.object({
        state: z.string().optional(),
        error: z.string().optional(),
        refusal: z.object({ reason: z.string().optional() }).optional(),
      }).parse(JSON.parse(line));
      if (parsed.error !== undefined) throw new Error(parsed.error);
      if (parsed.state === "refused") throw new Error(`fixture fence refused: ${parsed.refusal?.reason ?? "unknown"}`);
      return parsed;
    },
    dispose: async () => { for (const child of children) await stop(child); } };
}


export async function attemptingOwnedWrite(h: Pick<Awaited<ReturnType<typeof ownedWorkerLifetimeFixture>>, "database" | "fence">, run: RunRecord) {
  const proof = { ...WRITE_INTENT_ATTEMPTING.bindingProof, runId: run.envelope.runId,
    attempt: run.envelope.attempt, afterPrepareSpanPath: `${run.envelope.traceId}/crm-dates/prepare` };
  const bindingProofDigest = deriveWriteBindingProofDigest(proof);
  const intent = { ...WRITE_INTENT_ATTEMPTING, writeIntentId: randomUUID(), workflowId: run.envelope.workflow,
    itemId: run.envelope.itemId, runId: run.envelope.runId, runAttempt: run.envelope.attempt, bindingProof: proof, bindingProofDigest };
  await h.fence(writeFenceFixtureInput(h.database, { intent, attempt: { ...WRITE_ATTEMPT, writeIntentId: intent.writeIntentId,
    runId: intent.runId, runAttempt: intent.runAttempt, bindingProof: proof, bindingProofDigest } }));
  const stored = h.database.authority.writeIntents.get(intent.writeIntentId);
  if (stored === undefined || stored.status !== "attempting") throw new Error("fixture-write-fence-missing");
  return stored;
}

export async function commitOwnedWrite(database: Awaited<ReturnType<typeof ownedWorkerLifetimeFixture>>["database"], run: RunRecord) {
  const intent = await attemptingOwnedWrite({ database, fence: async input => database.authority.writeIntents.fenceAttempt(input) }, run);
  const owned = database.authority.runs.get(run.envelope.runId);
  if (!owned) throw new Error("fixture-write-owner-missing");
  const owner = { writeIntentId: intent.writeIntentId, workflowId: intent.workflowId, itemId: intent.itemId, runId: owned.envelope.runId,
    traceId: owned.envelope.traceId, attempt: intent.runAttempt, bindingProofDigest: intent.bindingProofDigest };
  const commit = { ...ATOMIC_WRITE_COMMIT, writeIntentId: intent.writeIntentId, generation: intent.generation,
    transaction: { ...LEDGER_PAYLOAD, ...owner, configFingerprint: owned.envelope.configFingerprint, fencedAt: intent.fencedAt,
      instance: owned.envelope.resolvedInstance.ucpath },
    committedSpan: { ...SPAN_OUTBOX_PAYLOAD, ...owner } };
  database.writes.commitWriteAttempt(commit, { ...atomicWriteCheckpoint(commit), claimGeneration: owned.claimGeneration,
    descriptorVersion: owned.envelope.descriptorVersion, contractFingerprint: owned.envelope.contractFingerprint });
}
