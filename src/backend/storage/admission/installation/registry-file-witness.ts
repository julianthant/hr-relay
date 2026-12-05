import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { z } from "zod";
import type { LogoutOperationSchema } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { isPreviewStateRoot } from "../../../app/config/runtime-isolation.js";
import { fileIdentityObservation, readPrivateFile, sameDirectory } from "../../configuration/credential-safe-file.js";
import { fileStatus, privateFileNumber } from "../../file-identity.js";
import { privatePathRejects } from "../../private-path.js";
import { windowsPathSecurityWitness } from "../../windows-private-path.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { fail } from "./control-files.js";
import type { InstallationLocator } from "./locator-records.js";
import { profileOperationInventory } from "./profile-registry-evidence.js";
import { FENCE, markerPath } from "./root-ownership.js";

export function captureProfileRegistryWitness(control: string, locator: InstallationLocator, includeAncestry = false) {
  const machine = join(locator.stateRoot, "machine");
  const operations = join(machine, "operations");
  const directories = [operations];
  const roots = [control, locator.stateRoot, locator.artifactRoot, machine, ...directories];
  for (const directory of roots) assertNoSymlinkComponents(directory);
  const membership = profileRegistryStatWitness(control, locator, directories);
  const ancestry = new Set<string>();
  if (includeAncestry) for (const directory of roots) {
    for (let parent = dirname(directory); !ancestry.has(parent); parent = dirname(parent)) ancestry.add(parent);
  }
  const files = profileEvidencePaths(control, locator);
  const operationPaths = directories.flatMap(directory => lstatMaybe(directory) === undefined ? [] : readdirSync(directory).sort().map(name => join(directory, name)));
  const paths = [...new Set([...files, ...roots,
    join(dirname(control), "fixed-layout.json"),
    ...["profile-publication.json", "journal.json", "profile-control-upgrade.json", "device-recertification.json", "account-deletion.json"].map(name => join(control, name)),
    join(locator.stateRoot, FENCE), join(locator.artifactRoot, FENCE),
    ...operationPaths, ...ancestry])];
  const witness = profileRegistryStatWitness(control, locator, paths, ancestry);
  if (membership !== profileRegistryStatWitness(control, locator, directories)) fail("profile-registry-observation-changed");
  return { paths, witness, ancestry, nativePaths: process.platform === "win32" && includeAncestry
    ? new Set([...files, ...roots, ...ancestry, ...operationPaths.filter(path => path.endsWith(".json"))]) : undefined };
}
export const BROWSER_ROOTS_STAGE = /^\.browser-roots\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u;
const registryMembers = (members: string[]) => JSON.stringify(members.filter(name => name !== ".browser-roots.lock"
  && !BROWSER_ROOTS_STAGE.test(name)).sort());
const registryIdentityOnly = (path: string, control: string, ancestry?: ReadonlySet<string>) => path === control || ancestry?.has(path) === true;
function registryPathWitness(stat: ReturnType<typeof bigintStat>, identityOnly: boolean, members?: string): string {
  if (stat === undefined) return "absent";
  const identity = [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid];
  if (members !== undefined) return [...identity, members].join(":");
  if (identityOnly) return identity.join(":");
  return [...identity, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}
const bigintStat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
export function profileRegistryStatWitness(control: string, locator: InstallationLocator, paths: readonly string[], ancestry?: ReadonlySet<string>): string {
  for (const directory of [control, locator.stateRoot, locator.artifactRoot]) assertNoSymlinkComponents(directory);
  const machine = join(locator.stateRoot, "machine");
  return paths.map(path => {
    const stat = bigintStat(path);
    return registryPathWitness(stat, registryIdentityOnly(path, control, ancestry),
      stat !== undefined && path === machine ? registryMembers(readdirSync(path)) : undefined);
  }).join("|");
}
export async function asyncRegistryWitness(control: string, locator: InstallationLocator, capture: ReturnType<typeof captureProfileRegistryWitness>) {
  const machine = join(locator.stateRoot, "machine");
  const observations = await Promise.allSettled(capture.paths.map(async path => {
    try {
      const { stat, security } = capture.nativePaths?.has(path) === true
        ? await windowsPathSecurityWitness(path) : { stat: await lstat(path, { bigint: true }), security: "" };
      const metadata = registryPathWitness(stat, registryIdentityOnly(path, control, capture.ancestry),
        path === machine && stat.isDirectory() ? registryMembers(await readdir(path)) : undefined);
      return { metadata, security };
    } catch (error) {
      if (typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT") return { metadata: "absent", security: "" };
      throw error;
    }
  }));
  const parts = observations.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  const errors = observations.flatMap(result => {
    if (result.status === "fulfilled") return [];
    const reason: unknown = result.reason;
    return [reason];
  });
  if (errors.length !== 0) throw new AggregateError(errors, "profile-registry-observation-failed");
  return { metadata: parts.map(part => part.metadata).join("|"),
    security: capture.nativePaths === undefined ? "" : parts.map(part => part.security).join("|") };
}

function profileEvidencePaths(control: string, locator: InstallationLocator): readonly string[] {
  const machine = join(locator.stateRoot, "machine");
  return [join(control, "installation.json"), join(control, "locator.json"), join(control, "profile-registry.json"),
    markerPath(locator.stateRoot), markerPath(locator.artifactRoot), join(machine, "profiles.json"),
    join(machine, "profile-registry-version.json"),
    ...(isPreviewStateRoot(locator.stateRoot) ? [] : [join(machine, "profile-verifiers.json"), join(machine, "profile-pepper")])];
}

/** Observe the inputs of the runtime registry, storage roots and lane source checks. */
export function observeDashboardReadCustody(control: string, locator: InstallationLocator, database: string): (() => boolean) | undefined {
  const publication = join(control, "profile-publication.json");
  if (lstatMaybe(publication) !== undefined) return undefined;
  const operations = join(locator.stateRoot, "machine", "operations");
  const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  // Sample membership before enumerating it, so a new operation cannot escape later validation.
  const operationsStatus = stat(operations);
  const files = [...profileEvidencePaths(control, locator), join(control, "account-deletion.json"),
    join(control, "journal.json"), join(control, "profile-control-upgrade.json"), join(control, "device-recertification.json"),
    join(dirname(control), "fixed-layout.json"), join(locator.stateRoot, FENCE), join(locator.artifactRoot, FENCE),
    database, `${database}-wal`, `${database}-shm`, `${database}-journal`,
    ...(operationsStatus?.isDirectory() === true
      ? readdirSync(operations).filter(name => name.endsWith(".json")).map(name => join(operations, name))
      : [])];
  const directories = new Set<string>();
  for (const directory of [join(dirname(database), "artifacts"), dirname(operations), ...files.map(path => dirname(path))]) {
    let path = directory;
    while (path !== operations && !directories.has(path)) {
      directories.add(path);
      const parent = dirname(path);
      if (parent === path) break;
      path = parent;
    }
  }
  const roots = [...directories].map(path => ({ path, before: stat(path), content: false }));
  if (roots.some(({ before }) => before?.isDirectory() !== true)) return undefined;
  const paths = [...roots,
    { path: operations, before: operationsStatus, content: true },
    { path: publication, before: undefined, content: true },
    ...files.map(path => ({ path, before: stat(path), content: true }))];
  return () => paths.every(({ path, before, content }) => {
    const after = stat(path);
    return before === undefined || after === undefined ? before === after
      : before.dev === after.dev && before.ino === after.ino && before.mode === after.mode
        && before.uid === after.uid && before.nlink === after.nlink
        && (!content || (before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs));
  });
}

export function profileObservation(control: string, locator: InstallationLocator): string {
  const operations = profileOperationInventory(locator.stateRoot);
  const files = profileEvidencePaths(control, locator).map(path => {
    assertNoSymlinkComponents(path);
    const file = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined) fail("profile-registry-evidence-missing");
    return { path, ...fileIdentityObservation(file.identity),
      digest: createHash("sha256").update(file.bytes).digest("hex") };
  });
  return canonicalJsonStringify({ files, operations });
}

export function assertNativeLogoutSource(locator: InstallationLocator, operation: z.infer<typeof LogoutOperationSchema>): void {
  const path = join(locator.stateRoot, "profiles", operation.profileId, "state.db"), source = fileStatus(path);
  if (!source.isFile() || privateFileNumber(source.nlink) !== 1 || privatePathRejects(path, source, "owner")
    || !sameDirectory({ device: source.dev, inode: source.ino }, operation.source.database)) fail("profile-logout-native-source-changed");
}
