import { fileStatus, fileIdentityObservation, privateFileNumber, sameDirectory } from "../file-identity.js";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readlinkSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { z } from "zod";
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
function unsafePath(reason: "symlink" | "type" | "link-count" | "owner" | "mode"): never {
  throw new Error("profile-inventory-path-unsafe", { cause: new Error(`profile-inventory-${reason}`) });
}

export function inventoryFileIdentity(path: string) {
  return checkedIdentity(path, fileStatus(path));
}

function checkedIdentity(path: string, info: NonNullable<ReturnType<typeof fileStatus>>) {
  if (info.isSymbolicLink()) unsafePath("symlink");
  if (!info.isFile() && !info.isDirectory()) unsafePath("type");
  if (info.isFile() && privateFileNumber(info.nlink) !== 1) unsafePath("link-count");
  if (privatePathRejects(path, info, "group-write")) unsafePath(privatePathRejects(path, info, "owner") ? "owner" : "mode");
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
    const path = join(directory, name); inventoryFileIdentity(path);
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

function skipLocalFile({ flat, local }: { flat: boolean; local: string }, path: string, entry: ReturnType<typeof inventoryFileIdentity>, startupReceipt: boolean) {
  if (startupReceipt && (entry.directory || privatePathRejects(path, fileStatus(path), "file-0600"))) throw new Error("profile-inventory-path-unsafe");
  if (startupReceipt) return true;
  if (!flat && PROFILE_LOG_FILES.includes(local)) {
    if (entry.directory) throw new Error("profile-inventory-log-database-unsafe");
    return true;
  }
  if (flat && (local === ".runtime-owner.json" || local === "artifacts/.runtime-owner.json" || local === "locks")) return true;
  return false;
}

type Entry = ReturnType<typeof inventoryFileIdentity>;

function transientFile(walk: Walk, path: string, insideBrowserProfile: boolean) {
  const local = relative(walk.root, path);
  if (insideBrowserProfile || local === join("logs", "boot.jsonl")) return true;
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
  for (const child of children) {
    const path = join(parent.path, child.name);
    if (visit(walk, path, insideBrowserProfile, child.isFile()) !== "missing") continue;
    const remaining = children.filter(entry => entry !== child).map(entry => entry.name);
    verifyRemoval(parent, remaining, walk.identities.slice(start));
  }
}

function verifyRemoval(parent: Entry, remaining: string[], previous: Entry[]) {
  const current = inventoryFileIdentity(parent.path);
  if (!current.directory || !sameDirectory(parent, current) || current.mode !== parent.mode) throw new Error("profile-inventory-directory-changed");
  if (!isDeepStrictEqual(readdirSync(parent.path).sort(), remaining) || !isDeepStrictEqual(current, inventoryFileIdentity(parent.path))) {
    throw new Error("profile-inventory-directory-changed");
  }
  for (const entry of previous) {
    if (!isDeepStrictEqual(entry, inventoryFileIdentity(entry.path))) throw new Error("profile-inventory-file-changed");
  }
}

function visit(walk: Walk, path: string, insideBrowserProfile = false, listedFile = false): void | "missing" {
  const { root, assertPath, browserRoots, flat, identities, copies, unsupported } = walk;
  assertPath(path);
  if (!listedFile && staleChromeVersionLink(path, browserRoots)) return;
  const local = relative(root, path), parts = local.split(sep), top = parts[0];
  const startupReceipt = !flat && isStartupReceiptFile(local);
  const info = listedFile && transientFile(walk, path, insideBrowserProfile) ? fileStatus(path, true) : fileStatus(path);
  if (info === undefined) return "missing";
  const entry = checkedIdentity(path, info);
  if (listedFile && entry.directory) unsafePath("type");
  identities.push(entry);
  if (skipLocalFile({ flat, local }, path, entry, startupReceipt)) return;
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
