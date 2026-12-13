import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { BranchProfileRefusedError, registeredBranch } from "./branch-registry.js";
import { readBranchLaunch, readDisposableProfileWorkspace, readPreviewRuntime, windowsLocalApplicationData } from "../../../models/config/secrets.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../storage/configuration/duo-signing.js";
import { definePreviewRuntime, PreviewRuntimeRefusedError, runtimeProfiles, RuntimeProfileSchema, type PreviewRuntime, type RuntimeProfile } from "../../../models/config/define-runtime-isolation.js";

export type ApplicationDataHostFacts =
  | { readonly platform: "win32"; readonly localAppData: string | undefined }
  | { readonly platform: Exclude<NodeJS.Platform, "win32">; readonly homeDirectory: string };

class ApplicationDataWorkspaceRefusedError extends Error {
  readonly code = "APPLICATION_DATA_WORKSPACE_REFUSED";
  constructor(readonly reason: "missing-local-appdata" | "invalid-local-appdata") {
    super(ERROR_CATALOG.APPLICATION_DATA_WORKSPACE_REFUSED.text);
    this.name = "ApplicationDataWorkspaceRefusedError";
  }
}

export function currentApplicationDataHostFacts(): ApplicationDataHostFacts {
  const platform = process.platform;
  return platform === "win32"
    ? { platform, localAppData: windowsLocalApplicationData() }
    : { platform, homeDirectory: userInfo().homedir };
}

export function installedApplicationDataWorkspace(host: ApplicationDataHostFacts, profile: RuntimeProfile): string {
  const { namespace } = runtimeProfiles[profile];
  if (host.platform !== "win32") {
    if (!posix.isAbsolute(host.homeDirectory) || posix.resolve(host.homeDirectory) !== host.homeDirectory) throw new Error("application-data-home-invalid");
    return posix.join(host.homeDirectory, "Library", "Application Support", namespace);
  }
  const local = host.localAppData;
  if (local === undefined) throw new ApplicationDataWorkspaceRefusedError("missing-local-appdata");
  const parts = local.slice(3).split("\\");
  if (!/^[a-z]:\\/iu.test(local) || win32.resolve(local) !== local || parts.some(part => {
    const base = part.split(".")[0].replace(/ +$/u, "");
    return part === "" || part.startsWith(" ") || /[. ]$/u.test(part) || /[<>:"/|?*]/u.test(part)
      || [...part].some(character => character.charCodeAt(0) < 32)
      || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])$/iu.test(base);
  })) throw new ApplicationDataWorkspaceRefusedError("invalid-local-appdata");
  return win32.join(local, namespace);
}

export function within(parent: string, path: string): boolean {
  const fromParent = relative(parent, path);
  return !isAbsolute(fromParent) && fromParent !== ".." && !fromParent.startsWith(`..${sep}`);
}

export function branchProfilesRoot(host: ApplicationDataHostFacts): string {
  const paths = host.platform === "win32" ? win32 : posix;
  return paths.join(paths.dirname(installedApplicationDataWorkspace(host, "development")), "Relay-branches");
}

function validatedBranch() {
  const launch = readBranchLaunch();
  if (launch === undefined) return undefined;
  if (readDisposableProfileWorkspace() !== undefined || readPreviewRuntime() !== undefined) {
    throw new BranchProfileRefusedError("branch workspace conflicts with another launch");
  }
  return registeredBranch(branchProfilesRoot(currentApplicationDataHostFacts()), launch.branch, launch.raw);
}

export const runtimeBranch = validatedBranch();

export function overlapsBranchProfiles(workspace: string, host: ApplicationDataHostFacts): boolean {
  const root = branchProfilesRoot(host);
  const overlaps = (path: string) => within(path, workspace) || within(workspace, path);
  return overlaps(root) || (statSync(root, { throwIfNoEntry: false }) !== undefined && overlaps(realpathSync(root)));
}

function overlapsInstalledProfile(workspace: string, host: ApplicationDataHostFacts): boolean {
  const overlaps = (path: string) => within(path, workspace) || within(workspace, path);
  return overlapsBranchProfiles(workspace, host) || RuntimeProfileSchema.options.some(profile => {
    const installed = installedApplicationDataWorkspace(host, profile);
    return overlaps(installed) || (statSync(installed, { throwIfNoEntry: false }) !== undefined && overlaps(realpathSync(installed)));
  });
}

export const PREVIEW_FOLDER_MARKERS = Object.freeze({
  store: ".relay-preview-store", cache: ".relay-preview-vite-cache", reservation: ".relay-preview-reservation",
} as const);
const OWNED_FOLDER_MARKERS: readonly string[] = [...Object.values(PREVIEW_FOLDER_MARKERS), DISPOSABLE_PROFILE_CLONE_MARKER];

function storeAdmissionRefusal(workspace: string): string | undefined {
  for (let path = dirname(workspace), last = workspace; path !== last; last = path, path = dirname(path)) {
    if (OWNED_FOLDER_MARKERS.some(marker => lstatSync(join(path, marker), { throwIfNoEntry: false }) !== undefined)) return "preview-store-inside-an-owned-folder";
  }
  const entries = readdirSync(workspace);
  if (entries.some(entry => entry !== PREVIEW_FOLDER_MARKERS.store && OWNED_FOLDER_MARKERS.includes(entry))) return "preview-store-is-another-owned-folder";
  if (entries.length > 0 && !entries.includes(PREVIEW_FOLDER_MARKERS.store)) return "preview-store-holds-unmarked-content";
  return undefined;
}

export function validatePreviewStoreDirectory(workspace: string, host: ApplicationDataHostFacts = currentApplicationDataHostFacts()): void {
  try {
    const temporary = realpathSync(tmpdir());
    if (!isAbsolute(workspace) || workspace === temporary || !within(temporary, workspace)
      || realpathSync(workspace) !== workspace || !lstatSync(workspace).isDirectory()) {
      throw new Error("preview-store-must-be-a-canonical-temporary-directory");
    }
    if (overlapsInstalledProfile(workspace, host)) throw new Error("preview-store-overlaps-installed-profile");
    const refusal = storeAdmissionRefusal(workspace);
    if (refusal !== undefined) throw new Error(refusal);
  } catch (cause) {
    throw new PreviewRuntimeRefusedError("storeDirectory", "requires an isolated temporary directory", { cause });
  }
}

export function validatePreviewRuntime(launch: PreviewRuntime, host: ApplicationDataHostFacts = currentApplicationDataHostFacts()): PreviewRuntime {
  validatePreviewStoreDirectory(launch.storeDirectory, host);
  return launch;
}

export function previewRuntimeFromEnvironment(): PreviewRuntime | undefined {
  const raw = readPreviewRuntime();
  if (raw === undefined) return undefined;
  let input: unknown;
  try { input = JSON.parse(raw); }
  catch { throw new PreviewRuntimeRefusedError("launch", "invalid launch JSON"); }
  return validatePreviewRuntime(definePreviewRuntime(input));
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function previewViteCacheDirectory(launchNonce: string): string {
  return join(realpathSync(tmpdir()), `relay-preview-vite-${digest(launchNonce)}`);
}

function readOwnedFolderMarker(path: string, kind: "cache" | "reservation"): string | undefined {
  const folder = lstatSync(path, { throwIfNoEntry: false });
  if (folder?.isDirectory() !== true || folder.uid !== (process.getuid?.() ?? folder.uid)) return undefined;
  const marker = join(path, PREVIEW_FOLDER_MARKERS[kind]);
  if (lstatSync(marker, { throwIfNoEntry: false })?.isFile() !== true) return undefined;
  try { return readFileSync(marker, "utf8"); }
  catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
  }
  return undefined;
}

function previewCachesForStore(store: string, reservedOwner?: string): string[] {
  const temporary = realpathSync(tmpdir()), storeDigest = digest(store);
  const caches: string[] = [];
  for (const entry of readdirSync(temporary)) {
    const owner = /^relay-preview-vite-([a-f0-9]{64})$/u.exec(entry)?.[1];
    if (owner === undefined) continue;
    const cache = join(temporary, entry);
    if (owner === reservedOwner || readOwnedFolderMarker(cache, "cache") === `${owner}:${storeDigest}`) caches.push(cache);
  }
  return caches;
}

function createOwnedFolder(path: string, kind: "cache" | "reservation", owner: string): () => void {
  const marker = join(path, PREVIEW_FOLDER_MARKERS[kind]);
  mkdirSync(path, { mode: 0o700 });
  try { writeFileSync(marker, owner, { mode: 0o600, flag: "wx" }); }
  catch (cause) { rmSync(path, { recursive: true }); throw cause; }
  return () => {
    if (readOwnedFolderMarker(path, kind) === owner) rmSync(path, { recursive: true });
  };
}

function markPreviewStore(store: string): void {
  const marker = join(store, PREVIEW_FOLDER_MARKERS.store);
  if (lstatSync(marker, { throwIfNoEntry: false })?.isFile() === true) return;
  const file = openSync(marker, "wx", 0o600);
  try { closeSync(file); }
  catch (cause) { unlinkSync(marker); throw cause; }
}

export function reservePreviewFolders(preview: PreviewRuntime, launchNonce: string): () => void {
  const store = preview.storeDirectory, owner = digest(launchNonce), reservation = `${store}.preview-running`;
  let releaseReservation: () => void;
  try { releaseReservation = createOwnedFolder(reservation, "reservation", owner); }
  catch (cause) {
    const caches = previewCachesForStore(store, readOwnedFolderMarker(reservation, "reservation"));
    throw new PreviewRuntimeRefusedError("storeDirectory",
      `requires an unreserved store. Confirm the preview has stopped before removing these folders.\n${[reservation, ...caches].join("\n")}`, { cause });
  }
  let releaseCache: (() => void) | undefined;
  try {
    const caches = previewCachesForStore(store);
    if (caches.length > 0) throw new PreviewRuntimeRefusedError("storeDirectory",
      `found Vite cache folders. Confirm the preview has stopped before removing them.\n${caches.join("\n")}`);
    const release = createOwnedFolder(previewViteCacheDirectory(launchNonce), "cache", `${owner}:${digest(store)}`);
    releaseCache = release;
    markPreviewStore(store);
    return () => { try { release(); } finally { releaseReservation(); } };
  } catch (cause) {
    try { releaseCache?.(); } finally { releaseReservation(); }
    if (cause instanceof PreviewRuntimeRefusedError) throw cause;
    throw new PreviewRuntimeRefusedError("launch", "could not mark the store or create a private Vite cache", { cause });
  }
}
