import { primaryFirstAggregate } from "./verified-artifact-io.js";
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

function deadClaim(suffix: string) {
  const pid = /^([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/u.exec(suffix)?.[1];
  return pid !== undefined && Number(pid) <= 0x7fff_ffff && observePid(Number(pid)).state === "gone";
}

function claimContents(directory: string) {
  const status = fileStatus(directory);
  if (!status.isDirectory() || status.isSymbolicLink() || privatePathRejects(directory, status, "directory-0700")
    || realpathSync(directory) !== directory) throw new Error("named-file-output-stage-claim-invalid");
  return readdirSync(directory);
}

export function assertCrmLockAvailable(lock: string, own?: string) {
  const prefix = `${basename(lock)}.claim-`;
  for (const name of readdirSync(dirname(lock))) {
    if (!name.startsWith(prefix) || name === own) continue;
    if (!deadClaim(name.slice(prefix.length)) || claimContents(join(dirname(lock), name)).length) {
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
    catch (cleanup) { throw primaryFirstAggregate(error, cleanup, "named-file-output-claim-cleanup-failed"); }
    throw error;
  }
  rmdirSync(directory);
}

function removeClaimed(path: string, directory: string, expected: {
  identity: Parameters<typeof sameDirectory>[0]; links: number; changed: string; bytes?: Buffer; check?: () => void;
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
    expected.check?.();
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

function assertNoUnresolvedStages(lock: string, outboxId: string) {
  const prefix = `.relay-${outboxId}-`;
  if (readdirSync(dirname(lock)).some(name => name.startsWith(prefix) && /^\d+\.tmp(?:$|\.claim-)/u.test(name.slice(prefix.length)))) {
    throw new Error("named-file-output-stage-claim-unresolved");
  }
}

export function releaseCrmArchiveLock(lock: string, identity: { dev: number | bigint; ino: number | bigint }, bytes: Buffer, outboxId: string) {
  const check = () => assertNoUnresolvedStages(lock, outboxId);
  check();
  withClaim(lock, directory => {
    removeClaimed(lock, directory, { identity: { device: identity.dev, inode: identity.ino }, links: 1, bytes, check, changed: "artifact-sink-lock-custody-changed" });
  });
}

function interruptedStage(stage: string, check: () => void) {
  const prefix = `${basename(stage)}.claim-`;
  let pending: string | undefined;
  for (const name of readdirSync(dirname(stage))) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length), directory = join(dirname(stage), name);
    const writer = /^[a-zA-Z0-9]{6}$/u.test(suffix);
    if (!writer && !deadClaim(suffix)) throw new Error("named-file-output-stage-claim-busy");
    const contents = claimContents(directory);
    if (!contents.length) {
      check();
      rmdirSync(directory);
      continue;
    }
    const leaf = writer ? "stage" : "file";
    if (pending || contents.length !== 1 || contents[0] !== leaf || fileStatus(stage, true)) {
      throw new Error("named-file-output-stage-claim-conflict");
    }
    pending = join(directory, leaf);
  }
  return pending;
}

function assertPublishedLink(path: string, identity: Parameters<typeof sameDirectory>[0]) {
  const published = fileStatus(path, true);
  if (!published?.isFile() || published.isSymbolicLink() || realpathSync(path) !== path
    || !sameDirectory(identity, { device: published.dev, inode: published.ino })) throw new Error("named-file-output-stage-owner-changed");
}

function removeStage(stage: string, published: string, entry: string, check: () => void) {
  const match = /^(\d+):(\d+)$/u.exec(entry);
  if (!match?.[1] || !match[2]) throw new Error("named-file-output-stage-owner-invalid");
  const pending = interruptedStage(stage, check), source = pending ?? stage;
  const current = fileStatus(source, true);
  if (!current && !pending) return;
  const identity = { device: match[1], inode: match[2] };
  if (!current?.isFile() || current.isSymbolicLink() || privatePathRejects(source, current, "owner")
    || !sameDirectory(identity, { device: current.dev, inode: current.ino })
    || ![1, 2].includes(privateFileNumber(current.nlink))) throw new Error("named-file-output-stage-owner-changed");
  const links = privateFileNumber(current.nlink);
  if (links === 2) assertPublishedLink(published, identity);
  const verify = () => {
    check();
    if (fileStatus(stage, true)) throw new Error("named-file-output-stage-claim-conflict");
    if (links === 2) assertPublishedLink(published, identity);
  };
  withClaim(stage, claim => {
    check();
    removeClaimed(source, claim, { identity, links, changed: "named-file-output-stage-owner-changed", check: verify });
  });
  if (pending) rmdirSync(dirname(pending));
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
    const failures: unknown[] = [];
    const check = () => {
      const current = readOwner();
      if (realpathSync(root) !== directory || !current || !sameDirectory(owner.identity, current.identity)
        || !owner.bytes.equals(current.bytes)) throw new Error("named-file-output-lock-owner-changed");
    };
    try {
      for (const [index, entry] of entries.entries()) {
        check();
        const file = files[index];
        if (!file) throw new Error("named-file-output-stage-owner-invalid");
        const stage = join(directory, `.relay-${row.outboxId}-${String(index)}.tmp`);
        try { removeStage(stage, join(directory, row.sourceRunId, file.relativePath), entry, check); }
        catch (error) { failures.push(error); }
      }
      check();
    } catch (error) {
      if (!failures.length) throw error;
      throw new AggregateError([...failures, error], String(error), { cause: error });
    }
    if (failures.length) throw new AggregateError(failures, String(failures[0]), { cause: failures[0] });
    const verify = () => assertNoUnresolvedStages(lock, row.outboxId);
    verify();
    removeClaimed(lock, claim, { identity: owner.identity, links: 1, bytes: owner.bytes, check: verify, changed: "named-file-output-lock-owner-changed" });
  });
}
