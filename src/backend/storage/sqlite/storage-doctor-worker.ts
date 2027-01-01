import { isMainThread, parentPort, type MessagePort } from "node:worker_threads";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { AuthoritySourceChangedError } from "./authority-readiness-image.js";
import { RequestSchema, type ReadinessSnapshotRequest } from "./storage-doctor-client.js";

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
