import { assertNoSymlinkComponents } from "../admission/process-root.js";
import { linkSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { CollectionArtifactOutputSchema } from "../../../models/artifacts/artifacts.js";
import { observePid } from "../admission/process-identity.js";
import { readPrivateFile } from "../configuration/credential-safe-file.js";
import { fileStatus, privateFileNumber, sameDirectory } from "../file-identity.js";
import { privatePathRejects } from "../private-path.js";
import type { ArtifactOutboxStorageRecord } from "../sqlite/storage-records.js";

export function isCrmArchive(row: ArtifactOutboxStorageRecord) {
  return row.projectionId === "crm-run-archives" && row.sinkId === `documents-file-${row.sourceRunId}`;
}

export function crmArchiveLock(directory: string, row: ArtifactOutboxStorageRecord) {
  return join(directory, `.${row.sourceRunId}.relay-output.lock`);
}

export function assertCrmLockAvailable(lock: string, own?: string) {
  const prefix = `${basename(lock)}.claim-`;
  for (const name of readdirSync(dirname(lock))) {
    if (!name.startsWith(prefix) || name === own) continue;
    const pid = /^([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/u.exec(name.slice(prefix.length))?.[1];
    if (!pid || Number(pid) > 0x7fff_ffff || observePid(Number(pid)).state !== "gone") {
      throw new Error("named-file-output-lock-claim-busy");
    }
  }
}

class ClaimRestoreError extends AggregateError {}

function withClaim(path: string, body: (directory: string) => void) {
  const directory = mkdtempSync(`${path}.claim-${String(process.pid)}-`);
  try { body(directory); }
  catch (error) {
    if (error instanceof ClaimRestoreError) throw error;
    try { rmdirSync(directory); }
    catch (cleanup) { throw new AggregateError([error, cleanup], String(error), { cause: error }); }
    throw error;
  }
  rmdirSync(directory);
}

function removeClaimed(path: string, directory: string, expected: {
  identity: Parameters<typeof sameDirectory>[0]; links: number; changed: string; bytes?: Buffer;
}) {
  const claimed = join(directory, "file");
  renameSync(path, claimed);
  try {
    const current = fileStatus(claimed);
    if (!current.isFile() || current.isSymbolicLink() || privatePathRejects(claimed, current, "owner")
      || !sameDirectory(expected.identity, { device: current.dev, inode: current.ino })
      || privateFileNumber(current.nlink) !== expected.links) throw new Error(expected.changed);
    if (expected.bytes && !readPrivateFile(claimed, { label: "lock", maxBytes: expected.bytes.length })?.bytes.equals(expected.bytes)) {
      throw new Error(expected.changed);
    }
    unlinkSync(claimed);
  } catch (error) {
    try {
      linkSync(claimed, path);
      unlinkSync(claimed);
    } catch (restore) {
      throw new ClaimRestoreError([error, restore], String(error), { cause: error });
    }
    throw error;
  }
}

export function releaseCrmArchiveLock(lock: string, identity: { dev: number | bigint; ino: number | bigint }) {
  withClaim(lock, directory => {
    removeClaimed(lock, directory, { identity: { device: identity.dev, inode: identity.ino }, links: 1, changed: "artifact-sink-lock-custody-changed" });
  });
}

function removeStage(directory: string, row: ArtifactOutboxStorageRecord, index: number, entry: string) {
  const match = /^(\d+):(\d+)$/u.exec(entry);
  if (!match?.[1] || !match[2]) throw new Error("named-file-output-stage-owner-invalid");
  const stage = join(directory, `.relay-${row.outboxId}-${String(index)}.tmp`);
  const current = fileStatus(stage, true);
  if (!current) return;
  const identity = { device: match[1], inode: match[2] };
  if (!current.isFile() || current.isSymbolicLink() || privatePathRejects(stage, current, "owner")
    || !sameDirectory(identity, { device: current.dev, inode: current.ino })
    || ![1, 2].includes(privateFileNumber(current.nlink))) throw new Error("named-file-output-stage-owner-changed");
  withClaim(stage, claim => removeClaimed(stage, claim, {
    identity, links: privateFileNumber(current.nlink), changed: "named-file-output-stage-owner-changed",
  }));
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
  if (!isCrmArchive(row)) return;
  if (!isAbsolute(root) || resolve(root) !== root) throw new Error("named-file-output-directory-invalid");
  assertNoSymlinkComponents(root);
  if (!fileStatus(root, true)) return;
  const directory = realpathSync(root);
  const lock = crmArchiveLock(directory, row);
  const files = CollectionArtifactOutputSchema.parse(row.payload.value).files;
  const readOwner = () => readPrivateFile(lock, { label: "lock", maxBytes: 128 + files.length * 48 });
  assertCrmLockAvailable(lock);
  const owner = readOwner();
  if (!owner) return;
  const entries = recordedStages(owner.bytes, row, files.length);
  if (!entries) return;
  withClaim(lock, claim => {
    assertCrmLockAvailable(lock, basename(claim));
    const current = readOwner();
    if (!current || !sameDirectory(owner.identity, current.identity) || !owner.bytes.equals(current.bytes)) {
      throw new Error("named-file-output-lock-owner-changed");
    }
    const check = () => {
      const status = fileStatus(lock);
      if (realpathSync(root) !== directory || !sameDirectory(owner.identity, { device: status.dev, inode: status.ino })
        || privateFileNumber(status.nlink) !== 1) throw new Error("named-file-output-lock-owner-changed");
    };
    const failures: unknown[] = [];
    for (const [index, entry] of entries.entries()) {
      check();
      try { removeStage(directory, row, index, entry); }
      catch (error) { failures.push(error); }
    }
    check();
    if (failures.length) throw new AggregateError(failures, String(failures[0]), { cause: failures[0] });
    removeClaimed(lock, claim, { identity: owner.identity, links: 1, bytes: owner.bytes, changed: "named-file-output-lock-owner-changed" });
  });
}
