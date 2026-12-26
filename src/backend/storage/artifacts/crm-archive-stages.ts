import { assertNoSymlinkComponents } from "../admission/process-root.js";
import { realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { CollectionArtifactOutputSchema } from "../../../models/artifacts/artifacts.js";
import { observePid } from "../admission/process-identity.js";
import { readPrivateFile, removeExactPath } from "../configuration/credential-safe-file.js";
import { fileStatus, privateFileNumber, sameDirectory } from "../file-identity.js";
import type { ArtifactOutboxStorageRecord } from "../sqlite/storage-records.js";

export function crmArchiveLock(directory: string, row: ArtifactOutboxStorageRecord) {
  return join(directory, `.${row.sourceRunId}.relay-output.lock`);
}

function removeStage(directory: string, row: ArtifactOutboxStorageRecord, index: number, entry: string) {
  const match = /^(\d+):(\d+)$/u.exec(entry);
  if (!match?.[1] || !match[2]) throw new Error("named-file-output-stage-owner-invalid");
  const stage = join(directory, `.relay-${row.outboxId}-${String(index)}.tmp`);
  const current = fileStatus(stage, true);
  if (!current) return;
  const identity = { device: match[1], inode: match[2] };
  if (!sameDirectory(identity, { device: current.dev, inode: current.ino })
    || ![1, 2].includes(privateFileNumber(current.nlink))) throw new Error("named-file-output-stage-owner-changed");
  removeExactPath(stage, identity, false, "named-file-output-stage-owner-changed");
}

function recordedStages(bytes: Buffer, row: ArtifactOutboxStorageRecord, count: number) {
  const [pid, time, outboxId, ...entries] = bytes.toString("utf8").split("\n");
  if (!pid || !/^[1-9]\d{0,9}$/u.test(pid) || Number(pid) > 0x7fff_ffff || observePid(Number(pid)).state !== "gone") return;
  if (outboxId !== row.outboxId || !time || new Date(time).toISOString() !== time || entries.pop() !== "" || entries.length > count) {
    throw new Error("named-file-output-lock-owner-invalid");
  }
  return entries;
}

export function reclaimCrmArchiveStages(root: string, row: ArtifactOutboxStorageRecord) {
  if (row.projectionId !== "crm-run-archives" || row.sinkId !== `documents-file-${row.sourceRunId}`) return;
  if (!isAbsolute(root) || resolve(root) !== root) throw new Error("named-file-output-directory-invalid");
  assertNoSymlinkComponents(root);
  if (!fileStatus(root, true)) return;
  const directory = realpathSync(root);
  const lock = crmArchiveLock(directory, row);
  const files = CollectionArtifactOutputSchema.parse(row.payload.value).files;
  const owner = readPrivateFile(lock, { label: "lock", maxBytes: 128 + files.length * 48 });
  if (!owner) return;
  const entries = recordedStages(owner.bytes, row, files.length);
  if (!entries) return;
  const check = () => {
    const current = fileStatus(lock);
    if (realpathSync(root) !== directory || !sameDirectory(owner.identity, { device: current.dev, inode: current.ino })) {
      throw new Error("named-file-output-lock-owner-changed");
    }
  };
  const failures: unknown[] = [];
  for (const [index, entry] of entries.entries()) {
    check();
    try { removeStage(directory, row, index, entry); }
    catch (error) { failures.push(error); }
  }
  check();
  if (failures.length) throw new AggregateError(failures, String(failures[0]), { cause: failures[0] });
  removeExactPath(lock, owner.identity, false, "named-file-output-lock-owner-changed");
}
