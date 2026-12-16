import { isMainThread, parentPort, Worker, type MessagePort } from "node:worker_threads";
import { z } from "zod";
import { SpanAuthorityReconciliationSchema, StorageHealthCauseSchema } from "../../../models/storage/storage-status.js";
import { AuthorityCopyInspectionSchema, StorageDoctorReportSchema } from "./recovery-contracts.js";
import { ReadinessRowsSchema } from "./authority-readiness-rows.js";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { AuthoritySourceChangedError } from "./authority-readiness-image.js";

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
  startupProof: z.strictObject({ digest: z.string().regex(/^[0-9a-f]{64}$/u), inspection: AuthorityCopyInspectionSchema }).optional(),
  startupRows: ReadinessRowsSchema.optional(),
  pointInTime: z.literal(true).optional(),
  proofToken: z.uuid().nullable().optional(),
});
export type ReadinessSnapshotRequest = z.infer<typeof ReadinessSnapshotRequestSchema>;
const ReadinessSnapshotEvidenceSchema = z.strictObject({
  authority: StorageDoctorReportSchema.shape.authority, spanAuthority: SpanAuthorityReconciliationSchema,
  initial: AuthorityIdentityReadSchema, final: AuthorityIdentityReadSchema, spanIdentity: AuthorityReadIdentitySchema.optional(),
  proofToken: z.uuid().optional(),
});
const ReadinessWorkerReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("result"), evidence: ReadinessSnapshotEvidenceSchema }),
  z.strictObject({ kind: z.literal("changed") }),
  z.strictObject({ kind: z.literal("closure-unproved") }),
]);

const RequestSchema = z.strictObject({ protocol: z.literal(PROTOCOL), inspection: ReadinessSnapshotRequestSchema });

type IdleInspector = Readonly<{ worker: Worker; proofToken?: string }>;
let idleWorker: IdleInspector | undefined;
export const IDLE_DOCTOR_WORKER_MS = 5_000;

function startWorker(): Worker {
  const worker = new Worker(backendEntry(new URL("./storage-doctor-worker.js", import.meta.url)), {
    name: "relay-storage-doctor", execArgv: workerExecArgv(), env: workerBootstrapEnvironment(), resourceLimits: { maxYoungGenerationSizeMb: 24 },
  });
  const drop = () => { if (idleWorker?.worker === worker) idleWorker = undefined; };
  return worker.on("error", drop).on("exit", drop);
}

export async function inspectDoctorOffThread(input: ReadinessSnapshotRequest, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const idle = idleWorker, worker = idle?.worker ?? startWorker();
  idleWorker = undefined;
  let reusable: IdleInspector | undefined;
  try {
    worker.ref();
    const inspection = idle?.proofToken !== undefined && idle.proofToken === input.proofToken ? { ...input, startupRows: undefined } : input;
    const reply = ReadinessWorkerReplySchema.parse(await requestInspection(worker, { protocol: PROTOCOL, inspection }, signal));
    if (reply.kind === "result") reusable = { worker, proofToken: reply.evidence.proofToken ?? idle?.proofToken };
    return reply;
  } finally {
    if (reusable !== undefined && idleWorker === undefined) parkIdleWorker(reusable);
    else await worker.terminate().catch((error: unknown) => {
      throw retainAuthoritySourceClosure([error], { nativeResource: worker });
    });
  }
}

function parkIdleWorker(idle: IdleInspector): void {
  idle.worker.unref();
  idleWorker = idle;
  setTimeout(() => { if (idleWorker === idle) expireIdleWorker(idle.worker); }, IDLE_DOCTOR_WORKER_MS).unref();
}

function expireIdleWorker(worker: Worker): void {
  idleWorker = undefined;
  void worker.terminate().catch((error: unknown) => { retainAuthoritySourceClosure([error], { nativeResource: worker }); });
}

function requestInspection(worker: Worker, request: z.infer<typeof RequestSchema>, signal: AbortSignal | undefined): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => {
      signal?.removeEventListener("abort", onAbort);
      worker.off("message", onMessage).off("error", onFailure).off("messageerror", onFailure).off("exit", onExit);
      finish();
    };
    const onMessage = (message: unknown) => settle(() => resolve(message));
    const onFailure = (error: unknown) => settle(() => reject(new Error("storage-doctor-worker-failed", { cause: error })));
    const onExit = (code: number) => onFailure(new Error(`storage-doctor-worker-exit-${String(code)}`));
    const onAbort = () => settle(() => reject(signal?.reason instanceof Error ? signal.reason : new Error("storage-doctor-worker-aborted", { cause: signal?.reason })));
    worker.on("message", onMessage).on("error", onFailure).on("messageerror", onFailure).on("exit", onExit);
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.postMessage(request);
  });
}

async function inspectSnapshot(port: MessagePort, input: ReadinessSnapshotRequest) {
  const { inspectReadinessSnapshot, StorageDoctorObservationChangedError } = await import("./storage-doctor.js");
  try {
    port.postMessage({ kind: "result", evidence: inspectReadinessSnapshot(input) });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) port.postMessage({ kind: "closure-unproved" });
    else if (error instanceof StorageDoctorObservationChangedError || error instanceof AuthoritySourceChangedError) port.postMessage({ kind: "changed" });
    else throw error;
  }
}

if (!isMainThread && parentPort !== null) {
  const port = parentPort;
  port.on("message", (message: unknown) => {
    void inspectSnapshot(port, RequestSchema.parse(message).inspection);
  });
}
