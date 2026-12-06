import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread, parentPort, Worker, workerData, type MessagePort } from "node:worker_threads";
import { z } from "zod";
import { SpanAuthorityReconciliationSchema, StorageHealthCauseSchema } from "../../../models/storage/storage-status.js";
import { StorageDoctorReportSchema } from "./recovery-contracts.js";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";

const PROTOCOL = "relay.storage-doctor.v1";
const AuthorityReadIdentitySchema = z.strictObject({
  authorityGeneration: z.number().int().nonnegative(),
  authorityContentFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type AuthorityReadIdentity = z.infer<typeof AuthorityReadIdentitySchema>;

const AuthorityIdentityReadSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("available"), identity: AuthorityReadIdentitySchema }),
  z.strictObject({ state: z.literal("unavailable"), cause: StorageHealthCauseSchema }),
]);
export type AuthorityIdentityRead = z.infer<typeof AuthorityIdentityReadSchema>;

const ReadinessSnapshotRequestSchema = z.strictObject({
  path: z.string().min(1),
  preserved: z.array(z.string().min(1)).max(128).optional(), busyTimeoutMs: z.number().int().positive(),
});
export type ReadinessSnapshotRequest = z.infer<typeof ReadinessSnapshotRequestSchema>;
const ReadinessSnapshotEvidenceSchema = z.strictObject({
  authority: StorageDoctorReportSchema.shape.authority, spanAuthority: SpanAuthorityReconciliationSchema,
  initial: AuthorityIdentityReadSchema, final: AuthorityIdentityReadSchema, spanIdentity: AuthorityReadIdentitySchema.optional(),
});
const ReadinessWorkerReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("result"), evidence: ReadinessSnapshotEvidenceSchema }),
  z.strictObject({ kind: z.literal("changed") }),
  z.strictObject({ kind: z.literal("closure-unproved") }),
]);

const RequestSchema = z.strictObject({ protocol: z.literal(PROTOCOL), inspection: ReadinessSnapshotRequestSchema });

export async function inspectDoctorOffThread(input: ReadinessSnapshotRequest, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "relay-storage-doctor-"));
  try {
    const worker = new Worker(backendEntry(new URL("./storage-doctor-worker.js", import.meta.url)), {
      name: "relay-storage-doctor", execArgv: workerExecArgv(), workerData: { protocol: PROTOCOL, inspection: input },
      env: { ...workerBootstrapEnvironment(), TMPDIR: scratch, TMP: scratch, TEMP: scratch },
    });
    return ReadinessWorkerReplySchema.parse(await waitForInspection(worker, signal));
  } finally {
    await rm(scratch, { recursive: true });
  }
}

function waitForInspection(worker: Worker, signal: AbortSignal | undefined): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let reply: unknown;
    let failure: unknown;
    const abort = () => { void worker.terminate(); };
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", (message: unknown) => { reply = message; });
    worker.once("error", (error: unknown) => { failure = error; });
    worker.once("messageerror", (error: unknown) => { failure = error; abort(); });
    worker.once("exit", code => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) reject(signal.reason);
      else if (code !== 0 || reply === undefined || failure !== undefined) {
        reject(new Error("storage-doctor-worker-failed", { cause: failure }));
      } else resolve(reply);
    });
  });
}

async function inspectSnapshot(port: MessagePort, input: ReadinessSnapshotRequest) {
  const { inspectReadinessSnapshot, StorageDoctorObservationChangedError } = await import("./storage-doctor.js");
  try {
    port.postMessage({ kind: "result", evidence: inspectReadinessSnapshot(input) });
  } catch (error) {
    if (error instanceof StorageDoctorObservationChangedError) port.postMessage({ kind: "changed" });
    else if (hasUnprovedSourceClosure(error)) port.postMessage({ kind: "closure-unproved" });
    else throw error;
  }
}

if (!isMainThread && parentPort !== null) {
  const request = RequestSchema.safeParse(workerData);
  if (request.success) void inspectSnapshot(parentPort, request.data.inspection);
}
