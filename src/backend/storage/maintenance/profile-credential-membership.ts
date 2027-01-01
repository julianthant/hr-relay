import { fileStatus, fileIdentityObservation, privateFileNumber, sameDirectory } from "../file-identity.js";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readlinkSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { z } from "zod";
import { bindErrorOrigin, type INVENTORY_CHECKS, type INVENTORY_FILE_KINDS } from "../../../models/failures/error-origins.js";
import { PositiveIntSchema } from "../../../rules/identity/ids.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { ProcessStartIdentitySchema } from "../admission/process-identity.js";
import { readPrivateFile } from "../configuration/credential-safe-file.js";
import { privatePathRejects } from "../private-path.js";
import type { AuthorityDatabase } from "../sqlite/authority-database.js";
import { PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { configuredBrowserRoots, retainedBrowserProfiles, type BrowserRegistryMembership } from "./profile-custody.js";
import { isStartupReceiptFile } from "../sqlite/startup-file-proof.js";
import { registryMembership, type ProfileBrowserClosure } from "./profile-browser-inventory.js";

const CredentialLockRecordSchema = z.strictObject({ schemaVersion: z.literal(1), kind: z.enum(["writer", "reaper"]), pid: PositiveIntSchema, processIdentity: ProcessStartIdentitySchema, acquisitionId: z.uuid() });

type CredentialMembershipCustody = Pick<ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]>, "slots" | "configSnapshots" | "artifactReferences" | "upgrades">;

type FileKind = typeof INVENTORY_FILE_KINDS[number];
type UnsafeCheck = typeof INVENTORY_CHECKS[number];

class ProfileInventoryRefused extends Error {
  readonly #reason: `unsafe-${UnsafeCheck}-${FileKind}`;

  static {
    bindErrorOrigin(ProfileInventoryRefused, error => ({ key: "inventory-refusal", reason: error.#reason }));
  }

  constructor(check: UnsafeCheck, kind: FileKind, message: "profile-inventory-path-unsafe" | "profile-inventory-log-database-unsafe" = "profile-inventory-path-unsafe") {
    super(message, { cause: new Error(`profile-inventory-${check}`) });
    this.name = "ProfileInventoryRefused";
    this.#reason = `unsafe-${check}-${kind}`;
  }
}

export function inventoryFileIdentity(path: string) {
  return inspectEntry(path, "other");
}

function inspectEntry(path: string, kind: FileKind, info = fileStatus(path)) {
  if (info.isSymbolicLink()) throw new ProfileInventoryRefused("symlink", kind);
  if (!info.isFile() && !info.isDirectory()) throw new ProfileInventoryRefused("type", kind);
  if (info.isFile() && privateFileNumber(info.nlink) !== 1) throw new ProfileInventoryRefused("link-count", kind);
  if (privatePathRejects(path, info, "group-write")) throw new ProfileInventoryRefused(privatePathRejects(path, info, "owner") ? "owner" : "mode", kind);
  return { path, directory: info.isDirectory(), ...fileIdentityObservation({ device: info.dev, inode: info.ino }), size: privateFileNumber(info.size),
    mode: privateFileNumber(info.mode), modified: "mtimeNs" in info ? info.mtimeNs.toString() : info.mtimeMs, changed: "ctimeNs" in info ? info.ctimeNs.toString() : info.ctimeMs };
}

function staleChromeVersionLink(path: string, profileDirectories: ReadonlySet<string>): boolean {
  if (basename(path) !== "RunningChromeVersion" || !profileDirectories.has(dirname(path))) return false;
  const info = fileStatus(path);
  return info.isSymbolicLink() && Number(info.uid) === process.getuid?.() && /^\d+(?:\.\d+){3}$/u.test(readlinkSync(path));
}

export function enumerateProfileCredentialMembership<Custody extends CredentialMembershipCustody>(
  admission: RuntimeAdmission, custody: Custody, savedBrowserRoot: string,
  browserClosure: Pick<ProfileBrowserClosure, "workerDirectory"> & Readonly<{
    shutdown?: boolean;
    ownedWriter?: Readonly<{ acquisitionId: string; pid: number }>; ownedCredentialStages?: readonly string[];
  }>) {
  const { ownedWriter, ownedCredentialStages = [] } = browserClosure;
  admission.assertLive();
  const root = admission.stateRoot, flat = admission.upgrade.profileMaintenanceSchemaVersion() === 6;
  if (admission.artifactRoot !== join(root, "artifacts")) throw new Error("profile-inventory-artifact-root-unavailable");
  const directory = join(root, "backups", "suspects");
  const suspects = !existsSync(directory) ? [] : readdirSync(directory).sort().map(name => {
    if (!/^suspect-\d+-[0-9a-f-]{36}\.sqlite(?:-(?:wal|shm))?$/u.test(name)) throw new Error("profile-inventory-suspect-unowned");
    const path = join(directory, name);
    inspectEntry(path, "database");
    return { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex"), companion: /-(?:wal|shm)$/u.test(name) };
  });
  const registry = registryMembership(admission);
  return admission.checks.withStatePaths(assertPath => enumerateCredentialMembership({
    root, flat, custody, savedBrowserRoot, assertPath, suspects, browserClosure, ownedWriter, ownedCredentialStages, registry,
  }));
}

type MembershipInput<Custody extends CredentialMembershipCustody> = {
  root: string; flat: boolean; custody: Custody; savedBrowserRoot: string; assertPath: (path: string) => void;
  suspects: readonly Readonly<{ path: string; sha256: string; companion: boolean }>[];
  browserClosure: Pick<ProfileBrowserClosure, "workerDirectory"> & { readonly shutdown?: boolean };
  ownedWriter: Readonly<{ acquisitionId: string; pid: number }> | undefined;
  ownedCredentialStages: readonly string[];
  registry: BrowserRegistryMembership | undefined;
};

function membershipWalk<Custody extends CredentialMembershipCustody>(input: MembershipInput<Custody>) {
  const { root, custody, savedBrowserRoot, browserClosure, registry, assertPath } = input;
  const profiles = retainedBrowserProfiles(root, custody, savedBrowserRoot, { browserClosure, registry });
  const browserRootPaths = [...new Set([...configuredBrowserRoots(root, custody, savedBrowserRoot), ...profiles.map(profile => profile.profileRoot)])];
  for (const path of browserRootPaths) assertPath(path);
  if (browserRootPaths.some(path => browserRootPaths.some(other => other !== path && path.startsWith(`${other}${sep}`)))) throw new Error("profile-inventory-browser-root-ambiguous");
  const identities: ReturnType<typeof inventoryFileIdentity>[] = [], copies: string[] = [], loginDataPaths: string[] = [], unsupported: string[] = [];
  const backupPaths: string[] = [], manifests: string[] = [];
  const browserRoots = new Set(profiles.map(profile => profile.profileDirectory));
  return { ...input, identities, copies, loginDataPaths, unsupported, backupPaths, manifests, browserRoots, browserRootPaths };
}

type Walk = ReturnType<typeof membershipWalk>;
function visitCredentials({ ownedCredentialStages, ownedWriter, copies }: Walk, path: string, parts: string[]) {
  if (ownedCredentialStages.includes(path)) return;
  if (parts.length === 2 && parts[1] === ".protected.lock" && ownedWriter !== undefined) {
    const file = readPrivateFile(path, { label: "lock", maxBytes: 4096 });
    if (file === undefined) throw new Error("credential-maintenance-writer-required");
    const lock = CredentialLockRecordSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
    if (lock.acquisitionId !== ownedWriter.acquisitionId || lock.pid !== ownedWriter.pid || lock.kind !== "writer") throw new Error("credential-maintenance-writer-mismatch");
    return;
  }
  if (parts.length !== 2 || !["protected.json", "chatgpt-account.json", "duo-webauthn.json"].includes(parts[1] ?? "")
    && !/^\.protected\.[0-9a-f-]{36}\.[0-9a-f-]{36}\.tmp$/u.test(parts[1] ?? "")) throw new Error("profile-inventory-credential-unowned");
  if (parts[1] !== "protected.json") copies.push(path);
}

function visitBackup({ suspects, copies, manifests, backupPaths }: Walk, path: string, parts: string[]) {
  if (parts.length === 3 && parts[1] === "suspects") {
    const bound = suspects.find(suspect => suspect.path === path);
    if (bound === undefined) throw new Error("profile-inventory-suspect-custody-unproved");
    copies.push(path);
    return;
  }
  if (parts.length !== 3 || parts[1] !== "authority") throw new Error("profile-inventory-backup-unverified");
  if (path.endsWith(".manifest.json")) manifests.push(path);
  else backupPaths.push(path);
}

function visitFile(walk: Walk, path: string, parts: string[], location: { top: string; configuredBrowserRoot: string | undefined; insideBrowserProfile: boolean }) {
  const { top, configuredBrowserRoot, insideBrowserProfile } = location;
  const { loginDataPaths, unsupported, copies, custody } = walk;
  if (top.startsWith("state.db")) { if (parts.length !== 1) throw new Error("profile-inventory-unowned-entry"); return; }
  if (top === "credentials") return visitCredentials(walk, path, parts);
  if (top === "backups") return visitBackup(walk, path, parts);
  if (configuredBrowserRoot !== undefined || top === "browsers") {
    if (configuredBrowserRoot === undefined) throw new Error("profile-inventory-browser-root-unowned");
    if (!insideBrowserProfile) throw new Error("profile-inventory-browser-membership-unavailable");
    if (basename(path) === "Login Data") loginDataPaths.push(path);
    else if (!["Local State", "Preferences", "Secure Preferences"].includes(basename(path))) unsupported.push(path);
    copies.push(path);
    return;
  }
  visitOutput(custody, path, { top, parts }, { unsupported, copies });
}

function visitOutput(custody: CredentialMembershipCustody, path: string, { top, parts }: { top: string; parts: string[] }, { unsupported, copies }: WalkOutputs) {
  if (top === "artifacts") {
    if (!custody.artifactReferences.some(ref => basename(path) === `${ref.sha256}.artifact`)) throw new Error("profile-inventory-artifact-unowned");
    unsupported.push(path);
  } else if (top !== "logs" || parts.length !== 2 || parts[1] !== "boot.jsonl") throw new Error("profile-inventory-unowned-entry");
  copies.push(path);
}

type WalkOutputs = Pick<Walk, "unsupported" | "copies">;
function checkBrowserDirectory({ browserRoots, custody }: Walk, path: string, configuredBrowserRoot: string | undefined, insideBrowserProfile: boolean) {
  if (configuredBrowserRoot !== undefined && !insideBrowserProfile && !browserRoots.has(path)) {
    const browserParts = relative(configuredBrowserRoot, path).split(sep).filter(Boolean);
    if (browserParts.length === 1 && !(browserParts[0] === "commands" && browserRoots.has(join(configuredBrowserRoot, "commands", "sharepoint")))
      && !custody.slots.some(slot => `w${slot.ordinal}` === browserParts[0])) throw new Error("profile-inventory-browser-membership-unavailable");
    if (browserParts.length === 2) throw new Error("profile-inventory-browser-membership-unavailable");
  }
}

function checkDirectory(top: string, parts: string[]) {
  if (top === "backups" && parts.length === 2 && !["authority", "suspects"].includes(parts[1] ?? "")) throw new Error("profile-inventory-backup-unowned");
  if (top === "credentials" && parts.length !== 1 || top === "artifacts" && parts.length !== 1 || top === "logs" && parts.length !== 1) throw new Error("profile-inventory-unowned-entry");
}

function skipLocalFile({ flat, local }: { flat: boolean; local: string }, path: string, info: NonNullable<ReturnType<typeof fileStatus>>) {
  const startupReceipt = !flat && isStartupReceiptFile(local);
  if (startupReceipt && info.isDirectory()) throw new ProfileInventoryRefused("type", "other");
  if (startupReceipt && privatePathRejects(path, info, "file-0600")) throw new ProfileInventoryRefused("mode", "other");
  if (startupReceipt) return true;
  if (!flat && PROFILE_LOG_FILES.includes(local)) {
    if (info.isDirectory()) throw new ProfileInventoryRefused("type", "database", "profile-inventory-log-database-unsafe");
    return true;
  }
  if (flat && (local === ".runtime-owner.json" || local === "artifacts/.runtime-owner.json" || local === "locks")) return true;
  return false;
}

function fileKind(walk: Walk, path: string, top: string | undefined): FileKind {
  if (top === "artifacts") return "evidence";
  if (top === "credentials") return "credential";
  if (top === "backups" || top === "state.db" || top === "state.db-wal" || top === "state.db-shm" || PROFILE_LOG_FILES.includes(top ?? "")) return "database";
  if (top === "browsers" || walk.browserRootPaths.some(root => path === root || path.startsWith(`${root}${sep}`))) return "browser";
  return "other";
}

type Entry = ReturnType<typeof inventoryFileIdentity>;

function transientFile(walk: Walk, path: string, insideBrowserProfile: boolean) {
  const local = relative(walk.root, path);
  if (insideBrowserProfile) return /(?:^LOCK$|\.tmp$|-(?:wal|shm|journal)$)/u.test(basename(path));
  if (local === join("logs", "boot.jsonl")) return true;
  if (local === "state.db-wal" || local === "state.db-shm") return true;
  if (walk.flat) return false;
  return PROFILE_LOG_FILES.includes(local) && !local.endsWith(".db") || isStartupReceiptFile(local) && local.endsWith(".tmp");
}

function visitChildren(walk: Walk, parent: Entry, insideBrowserProfile = false) {
  if (!walk.browserClosure.shutdown) {
    for (const name of readdirSync(parent.path).sort()) visit(walk, join(parent.path, name), insideBrowserProfile);
    return;
  }
  const children = readdirSync(parent.path, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const start = walk.identities.length;
  const remaining = new Set<string>(), temporary = new Set<string>();
  for (const child of children) {
    const path = join(parent.path, child.name);
    const listed = child.isFile() ? transientFile(walk, path, insideBrowserProfile) ? "transient" : "regular" : undefined;
    if (listed === "transient") temporary.add(path);
    if (visit(walk, path, insideBrowserProfile, listed) !== "missing") remaining.add(child.name);
  }
  if (remaining.size !== children.length) verifyRemoval(walk, parent, { remaining, temporary, start });
}

function verifyRemoval(walk: Walk, parent: Entry, { remaining, temporary, start }: { remaining: Set<string>; temporary: Set<string>; start: number }): void {
  const current = inventoryFileIdentity(parent.path);
  if (!current.directory || !sameDirectory(parent, current) || current.mode !== parent.mode) throw new Error("profile-inventory-directory-changed");
  const names = readdirSync(parent.path).sort();
  if (names.some(name => !remaining.has(name))) throw new Error("profile-inventory-directory-changed");
  let relist = false;
  if (!isDeepStrictEqual(current, inventoryFileIdentity(parent.path))) throw new Error("profile-inventory-directory-changed");
  for (const entry of walk.identities.slice(start)) {
    const info = temporary.has(entry.path) ? fileStatus(entry.path, true) : fileStatus(entry.path);
    if (info === undefined) {
      const name = basename(entry.path);
      remaining.delete(name);
      if (names.includes(name)) relist = true;
      walk.identities.splice(walk.identities.indexOf(entry), 1);
    } else if (!isDeepStrictEqual(entry, inspectEntry(entry.path, "other", info))) throw new Error("profile-inventory-file-changed");
  }
  if (relist) return verifyRemoval(walk, parent, { remaining, temporary, start });
  if (!isDeepStrictEqual(names, [...remaining])) throw new Error("profile-inventory-directory-changed");
  Object.assign(parent, current);
}

function visit(walk: Walk, path: string, insideBrowserProfile = false, listedFile?: "transient" | "regular"): void | "missing" {
  const { root, assertPath, browserRoots, flat, identities, copies, unsupported } = walk;
  assertPath(path);
  if (!listedFile && staleChromeVersionLink(path, browserRoots)) return;
  const local = relative(root, path), parts = local.split(sep), top = parts[0];
  const info = listedFile === "transient" ? fileStatus(path, true) : fileStatus(path);
  if (info === undefined) return "missing";
  const kind = fileKind(walk, path, top);
  const entry = inspectEntry(path, kind, info);
  if (listedFile && entry.directory) throw new ProfileInventoryRefused("type", kind);
  identities.push(entry);
  if (skipLocalFile({ flat, local }, path, info)) return;
  if (top === "files") {
    if (entry.directory) visitChildren(walk, entry);
    else { copies.push(path); unsupported.push(path); }
    return;
  }
  if (local === "") {
    visitChildren(walk, entry);
    return;
  }
  visitOwned(walk, path, { top, parts, insideBrowserProfile }, entry);
}

function visitOwned(walk: Walk, path: string, { top, parts, insideBrowserProfile }: { top: string | undefined; parts: string[]; insideBrowserProfile: boolean }, entry: Entry) {
  const { browserRootPaths, browserRoots } = walk;
  const configuredBrowserRoot = browserRootPaths.find(browserRoot => path === browserRoot || path.startsWith(`${browserRoot}${sep}`));
  const browserAncestor = browserRootPaths.some(browserRoot => browserRoot.startsWith(`${path}${sep}`));
  if (top === undefined || !configuredBrowserRoot && !browserAncestor && !["credentials", "backups", "browsers", "artifacts", "logs", "scratch", "state.db", "state.db-wal", "state.db-shm"].includes(top)) {
    throw new Error("profile-inventory-unowned-entry");
  }
  if (entry.directory) {
    checkBrowserDirectory(walk, path, configuredBrowserRoot, insideBrowserProfile);
    checkDirectory(top, parts);
    visitChildren(walk, entry, insideBrowserProfile || browserRoots.has(path));
    return;
  }
  visitFile(walk, path, parts, { top, configuredBrowserRoot, insideBrowserProfile });
}

function enumerateCredentialMembership<Custody extends CredentialMembershipCustody>(input: MembershipInput<Custody>) {
  const walk = membershipWalk(input);
  const { root, custody, savedBrowserRoot, identities, copies, loginDataPaths, unsupported, backupPaths, manifests, suspects } = walk;
  visit(walk, root);
  for (const suspect of suspects) if (!identities.some(entry => entry.path === suspect.path)) throw new Error("profile-inventory-suspect-missing");
  for (const ref of custody.artifactReferences) {
    if (!identities.some(entry => entry.path === join(root, "artifacts", `${ref.sha256}.artifact`))) throw new Error("profile-inventory-artifact-missing");
  }
  return { custody, savedBrowserRoot, identities, copies, loginDataPaths, unsupported, backupPaths, manifests, suspects };
}
