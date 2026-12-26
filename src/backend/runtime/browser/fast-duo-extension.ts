import { PROFILE_ENROLLMENT_EXTENSION_MODE } from "../../../models/config/duo-credential-store.js";
import { AbsolutePathSchema } from "../../../models/config/schema.js";
import { assertPrivateProfilePath, ProfileCustodyUnavailableError, profileReservations } from "../../storage/browser-roots.js";
import { fileStatus, privateFileNumber } from "../../storage/file-identity.js";
import { privatePathRejects } from "../../storage/private-path.js";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync, type Stats, type BigIntStats } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

declare const RELAY_PACKAGED_FAST_DUO_DIGESTS: Readonly<Partial<Record<string, string>>> | undefined;

class FastDuoExtensionError extends Error {
  constructor(options?: ErrorOptions) {
    super("Fast Duo extension files are unavailable or unsafe.", options);
    this.name = "FastDuoExtensionError";
  }
}

const WORKFLOW_EXTENSION_FILES = ["workflow-manifest.json", "LICENSE", "THIRD_PARTY_NOTICES.md", "src/workflow-background.js",
  "src/workflow-inpage.js", "src/workflow-content.js", "src/username.js", "src/duo-origin.js"] as const;

const RELAY_EXTENSION_FILES = ["relay-manifest.json", "LICENSE", "THIRD_PARTY_NOTICES.md", "src/relay-background.js", "src/relay-content.js", "src/relay-inpage.js",
  "src/service.js", "src/crypto.js", "src/accounts.js", "src/duo-origin.js", "src/username.js",
  "src/options.html", "src/options.js", "src/relay-options.js", "src/styles.css", "src/icons/autopilot.svg", "src/icons/shield-check.svg"] as const;

const hash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export function packagedFastDuoDigests(root: string): Readonly<Record<string, string>> {
  return Object.fromEntries([...new Set([...WORKFLOW_EXTENSION_FILES, ...RELAY_EXTENSION_FILES])]
    .map(name => [name, hash(readFileSync(join(root, name)))]));
}

function descriptorStat(descriptor: number): Stats | BigIntStats {
  return process.platform === "win32" ? fstatSync(descriptor, { bigint: true }) : fstatSync(descriptor);
}
function singleLink(links: number | bigint): boolean { return links === 1 || links === 1n; }
function modified(stat: Stats | BigIntStats): number | bigint { return "mtimeNs" in stat ? stat.mtimeNs : stat.mtimeMs; }

function verifyDescriptor(before: Stats | BigIntStats, after: Stats | BigIntStats) {
  if (before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || !singleLink(after.nlink) || modified(before) !== modified(after)
    || ("ctimeNs" in before && "ctimeNs" in after && before.ctimeNs !== after.ctimeNs)) throw new FastDuoExtensionError();
}

function verifyExtensionFile(path: string, descriptor: number, before: Stats | BigIntStats, digest: string) {
  const after = descriptorStat(descriptor);
  const observed = process.platform === "win32" ? lstatSync(path, { bigint: true }) : lstatSync(path);
  const check = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const checked = descriptorStat(check);
    verifyDescriptor(before, after);
    if (observed.ino !== after.ino || observed.dev !== after.dev || observed.isSymbolicLink() || !singleLink(observed.nlink)
      || checked.ino !== after.ino || checked.dev !== after.dev || !singleLink(checked.nlink) || !checked.isFile()
      || digest !== hash(readFileSync(check))) throw new FastDuoExtensionError();
  } finally { closeSync(check); }
}

function prepareExtension(sourceRoot: string, destination: string) {
  if (process.platform !== "win32") {
    mkdirSync(join(destination, "src", "icons"), { recursive: true, mode: 0o700 });
    return;
  }
  for (const directory of [sourceRoot, dirname(destination)]) {
    if (privatePathRejects(directory, fileStatus(directory), "directory-0700")) throw new FastDuoExtensionError();
  }
  for (const directory of [destination, join(destination, "src"), join(destination, "src", "icons")]) {
    try {
      mkdirSync(directory);
    } catch (cause) {
      throw new FastDuoExtensionError({ cause });
    }
    if (privatePathRejects(directory, fileStatus(directory), "directory-0700")) throw new FastDuoExtensionError();
  }
}

function packagedExtension(sourceRoot: string) {
  if (typeof RELAY_PACKAGED_FAST_DUO_DIGESTS === "undefined") return undefined;
  if (process.platform === "win32" || sourceRoot === resolve(import.meta.dirname, "../../../../fast-duo")) return RELAY_PACKAGED_FAST_DUO_DIGESTS;
  return undefined;
}

export function stageFastDuoExtension(sourceRoot: string, destination: string, mode: typeof PROFILE_ENROLLMENT_EXTENSION_MODE | "workflow"): void {
  if (realpathSync(sourceRoot) !== sourceRoot) throw new FastDuoExtensionError();
  const packagedDigests = packagedExtension(sourceRoot);
  prepareExtension(sourceRoot, destination);
  for (const name of mode === PROFILE_ENROLLMENT_EXTENSION_MODE ? RELAY_EXTENSION_FILES : WORKFLOW_EXTENSION_FILES) {
    const path = join(sourceRoot, name);
    if (realpathSync(path) !== path) throw new FastDuoExtensionError();
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = descriptorStat(descriptor);
      const unsafe = packagedDigests === undefined || process.platform === "win32" ? privatePathRejects(path, before, "group-write") : (Number(before.mode) & 0o022) !== 0;
      if (!before.isFile() || !singleLink(before.nlink) || unsafe) throw new FastDuoExtensionError();
      const bytes = readFileSync(descriptor);
      const digest = hash(bytes);
      if (packagedDigests !== undefined && packagedDigests[name] !== digest) throw new FastDuoExtensionError();
      verifyExtensionFile(path, descriptor, before, digest);
      writeFileSync(join(destination, name.endsWith("-manifest.json") ? "manifest.json" : name), bytes, { flag: "wx", mode: 0o600 });
    } finally { closeSync(descriptor); }
  }
}

export function deleteOwnedExtension(profileRoot: string, profileDirectory: string): void {
  const root = AbsolutePathSchema.parse(profileRoot), directory = AbsolutePathSchema.parse(profileDirectory);
  if (!directory.endsWith(`${sep}relay-extension`)) throw new ProfileCustodyUnavailableError();
  assertPrivateProfilePath(root, directory);
  if ([...profileReservations].some(path => path === directory || path.startsWith(`${directory}${sep}`))) throw new ProfileCustodyUnavailableError();
  const verify = (path: string): void => {
    const metadata = fileStatus(path, true);
    if (metadata === undefined) return;
    if (metadata.isSymbolicLink() || privatePathRejects(path, metadata, "group-write")
      || !(metadata.isDirectory() || metadata.isFile()) || metadata.isFile() && privateFileNumber(metadata.nlink) !== 1) throw new ProfileCustodyUnavailableError();
    if (metadata.isDirectory()) for (const name of readdirSync(path)) {
      if (["SingletonLock", "SingletonSocket", "SingletonCookie"].includes(name)) throw new ProfileCustodyUnavailableError();
      verify(join(path, name));
    }
  };
  verify(directory);
  rmSync(directory, { recursive: true, force: true });
  if (lstatSync(directory, { throwIfNoEntry: false }) !== undefined) throw new ProfileCustodyUnavailableError();
}
