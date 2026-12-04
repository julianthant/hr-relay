import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { fileIdentityObservation } from "../configuration/credential-safe-file.js";
import { descriptorStatus, fileChanged, fileModified, fileStatus, privateFileNumber } from "../file-identity.js";
import { privatePathRejects } from "../private-path.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";

export function readProcessCustodyFile(path: string, maxBytes = 1_048_576) {
  const parent = dirname(path), before = fileStatus(path);
  if (realpathSync(parent) !== parent || !fileStatus(parent).isDirectory() || !before.isFile() || before.isSymbolicLink()
    || (before.nlink !== 1 && before.nlink !== 1n) || before.size > maxBytes || privatePathRejects(path, before, "private")) throw new Error("worker-process-recovery-file-unsafe");
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer | undefined, primary: { error: unknown } | undefined;
  try {
    const opened = descriptorStatus(descriptor);
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("worker-process-recovery-source-changed");
    bytes = readFileSync(descriptor);
    const after = descriptorStatus(descriptor);
    const live = fileStatus(path);
    const identity = (stat: typeof before) => [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, fileModified(stat), fileChanged(stat)].map(value => typeof value === "bigint" ? value.toString() : value);
    if (canonicalJsonStringify(identity(before)) !== canonicalJsonStringify(identity(after))
      || canonicalJsonStringify(identity(before)) !== canonicalJsonStringify(identity(live)) || bytes.length !== privateFileNumber(before.size)) throw new Error("worker-process-recovery-source-changed");
  } catch (error) { primary = { error }; }
  try { closeSync(descriptor); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { descriptor: { descriptor, identity: before } }); }
  if (primary !== undefined) throw primary.error;
  if (bytes === undefined) throw new Error("worker-process-recovery-read-unproved");
  return { bytes, witness: { path, ...fileIdentityObservation({ device: before.dev, inode: before.ino }), digest: createHash("sha256").update(bytes).digest("hex") } };
}
