import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { BrowserRootsSchema, parseStoppedBrowserRootUpgradeSource } from "../../browser-root-contract.js";
import { fileIdentityObservation, readPrivateFile } from "../../configuration/credential-safe-file.js";
import { fsyncPath, privatePathRejects, replacePrivateFile, writePrivateStage } from "../../private-path.js";
import { AuthoritySourceClosureUnprovedError, retainAuthoritySourceClosure } from "../../source-closure.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";

export const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
export const BROWSER_ROOTS_STAGE = /^\.browser-roots\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u;
export function fail(reason: string): never { throw new Error(`runtime-control: ${reason}`); }
export function privateDirectory(path: string): void {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || privatePathRejects(path, stat, "directory-0700")) fail(`unsafe directory ${path}`);
}
export function dataDirectory(path: string): void {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || privatePathRejects(path, stat, "owner-write-only")) fail(`unsafe data root ${path}`);
}
export function privateFile(path: string): void {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || privatePathRejects(path, stat, "file-0600")) fail(`unsafe file ${path}`);
}
export function readStrict<T>(path: string, schema: z.ZodType<T>): T {
  privateFile(path);
  const expected = lstatSync(path, { bigint: true });
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let result: { value: T } | undefined;
  let primary: { error: unknown } | undefined;
  let descriptorIdentity = expected;
  try {
    const stat = fstatSync(fd, { bigint: true }); descriptorIdentity = stat;
    if (!stat.isFile() || stat.nlink !== 1n || privatePathRejects(path, stat, "file-0600")) fail(`unsafe file ${path}`);
    result = { value: schema.parse(JSON.parse(readFileSync(fd, "utf8"))) };
  } catch (error) { primary = { error }; }
  try { closeSync(fd); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error],
    { descriptor: { descriptor: fd, identity: descriptorIdentity } }); }
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error("installation-read-result-missing");
  return result.value;
}
export function atomicJson(path: string, value: unknown, parentKind: "control" | "data" = "control"): void {
  const directory = resolve(path, "..");
  if (parentKind === "control") privateDirectory(directory);
  else dataDirectory(directory);
  const temp = join(directory, `.${randomUUID()}.tmp`);
  let primary: { error: unknown } | undefined;
  try {
    writePrivateStage(temp, Buffer.from(`${JSON.stringify(value)}\n`));
    if (lstatMaybe(path)) privateFile(path);
    replacePrivateFile(temp, path);
    fsyncPath(directory);
  } catch (error) { primary = { error }; }
  if (primary?.error instanceof AuthoritySourceClosureUnprovedError) throw primary.error;
  let cleanupFailure: { error: unknown } | undefined;
  try { if (existsSync(temp)) unlinkSync(temp); }
  catch (error) { cleanupFailure = { error }; }
  if (cleanupFailure !== undefined) {
    if (primary !== undefined) throw new AggregateError([primary.error, cleanupFailure.error], "installation-publication-cleanup-failed", { cause: primary.error });
    throw cleanupFailure.error;
  }
  if (primary !== undefined) throw primary.error;
}
export function readProfileEvidence<T>(path: string, schema: z.ZodType<T>): T {
  const file = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 });
  if (file === undefined) fail("profile-registry-evidence-missing");
  return schema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
}

export function assertBrowserFormats(
  { control, machine, resolvedLocator }: Readonly<{ control: string; machine: string; resolvedLocator: { installationId: string } }>,
  stoppedForward: boolean, restoreOperationId: string | undefined,
) {
  if (!stoppedForward && lstatMaybe(join(control, "browser-root-upgrade.json"))) fail("browser-root-upgrade-pending");
  const path = join(machine, "browser-roots.json");
  const browsers = stoppedForward || restoreOperationId !== undefined
    ? parseStoppedBrowserRootUpgradeSource(readProfileEvidence(path, z.unknown())) : readProfileEvidence(path, BrowserRootsSchema);
  if (browsers.installationId !== resolvedLocator.installationId) fail("browser-registry-installation-mismatch");
  return browsers;
}

export function controlUpgradeFile(path: string, maxBytes = 1_048_576) {
  assertNoSymlinkComponents(path);
  const file = readPrivateFile(path, { label: "lock", maxBytes });
  if (file === undefined) fail("profile-control-upgrade-evidence-missing");
  return { ...fileIdentityObservation(file.identity, { preserveSafeNumbers: true }), digest: createHash("sha256").update(file.bytes).digest("hex") };
}
