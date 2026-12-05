import { lstatSync, realpathSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { readDisposableProfileWorkspace, readPreviewRuntime, readRuntimeProfile, windowsLocalApplicationData } from "../../../models/config/secrets.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { definePreviewRuntime, defineRuntimeIsolation, PreviewRuntimeRefusedError, runtimeProfiles, RuntimeProfileSchema, type PreviewRuntime, type RuntimeIsolation, type RuntimeProfile } from "../../../models/config/define-runtime-isolation.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../storage/configuration/duo-signing.js";

export const runtimeProfile = readRuntimeProfile();

export const rebuildRuntimeIsolation: RuntimeIsolation = defineRuntimeIsolation({
  stateRoot: ".tracker/data",
  artifactRoot: ".tracker/data/artifacts",
  backendPort: 3938,
  lockPort: 3939,
  frontendPort: 5174,
  processLockRoot: ".tracker/data/locks",
  browserProfileRoot: ".tracker/data/browsers",
  browserSessionNamespace: "hrauto-rebuild",
}, runtimeProfile);

export type ApplicationDataHostFacts =
  | { readonly platform: "win32"; readonly localAppData: string | undefined }
  | { readonly platform: Exclude<NodeJS.Platform, "win32">; readonly homeDirectory: string };

export class ApplicationDataWorkspaceRefusedError extends Error {
  readonly code = "APPLICATION_DATA_WORKSPACE_REFUSED";
  constructor(readonly reason: "missing-local-appdata" | "invalid-local-appdata") {
    super(ERROR_CATALOG.APPLICATION_DATA_WORKSPACE_REFUSED.text);
    this.name = "ApplicationDataWorkspaceRefusedError";
  }
}

function currentApplicationDataHostFacts(): ApplicationDataHostFacts {
  const platform = process.platform;
  return platform === "win32"
    ? { platform, localAppData: windowsLocalApplicationData() }
    : { platform, homeDirectory: userInfo().homedir };
}

let fixtureWorkspace: string | undefined;

/** The bound copy sign-in fixture workspace; it selects the fixture key store and the refusing Duo provider. */
export function copySigninFixtureWorkspace(): string | undefined { return fixtureWorkspace; }

/** Copy sign-in fixtures only: the caller has proved the workspace is a temporary fixture root for this non-production profile. */
export function useCopySigninFixtureWorkspace(workspace: string): void {
  if (runtimeProfile === "production" || fixtureWorkspace !== undefined || disposableProfileWorkspace !== undefined) throw new Error("copy-signin-target-refused");
  fixtureWorkspace = workspace;
}

export function applicationDataWorkspace(host?: ApplicationDataHostFacts, requested?: RuntimeProfile): string {
  const profile = requested ?? runtimeProfile;
  if (host === undefined && profile === runtimeProfile) {
    const workspace = (requested === undefined ? previewRuntime?.storeDirectory : undefined) ?? fixtureWorkspace ?? disposableProfileWorkspace;
    if (workspace !== undefined) return workspace;
  }
  return installedApplicationDataWorkspace(host ?? currentApplicationDataHostFacts(), profile);
}

function installedApplicationDataWorkspace(host: ApplicationDataHostFacts, profile: RuntimeProfile): string {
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

function within(parent: string, path: string): boolean {
  const fromParent = relative(parent, path);
  return !isAbsolute(fromParent) && fromParent !== ".." && !fromParent.startsWith(`..${sep}`);
}

function overlapsInstalledProfile(workspace: string): boolean {
  const host = currentApplicationDataHostFacts();
  const overlaps = (path: string) => within(path, workspace) || within(workspace, path);
  return RuntimeProfileSchema.options.some(profile => {
    const installed = installedApplicationDataWorkspace(host, profile);
    return overlaps(installed) || (statSync(installed, { throwIfNoEntry: false }) !== undefined && overlaps(realpathSync(installed)));
  });
}

export function validatePreviewRuntime(launch: PreviewRuntime): PreviewRuntime {
  const workspace = launch.storeDirectory;
  try {
    const temporary = realpathSync(tmpdir());
    if (!isAbsolute(workspace) || workspace === temporary || !within(temporary, workspace)
      || realpathSync(workspace) !== workspace || !lstatSync(workspace).isDirectory()) {
      throw new Error("preview-store-must-be-a-canonical-temporary-directory");
    }
    if (overlapsInstalledProfile(workspace)) throw new Error("preview-store-overlaps-installed-profile");
  } catch (cause) {
    throw new PreviewRuntimeRefusedError("storeDirectory", "requires an isolated temporary directory", { cause });
  }
  return launch;
}

function previewFromEnvironment(): PreviewRuntime | undefined {
  const raw = readPreviewRuntime();
  if (raw === undefined) return undefined;
  let input: unknown;
  try { input = JSON.parse(raw); }
  catch { throw new PreviewRuntimeRefusedError("launch", "invalid launch JSON"); }
  return validatePreviewRuntime(definePreviewRuntime(input));
}

export const previewRuntime = previewFromEnvironment();

export function isPreviewStateRoot(stateRoot: string): boolean {
  return previewRuntime !== undefined && stateRoot === join(previewRuntime.storeDirectory, rebuildRuntimeIsolation.stateRoot);
}

function validateDisposableProfileWorkspace(workspace: string): string {
  try {
    if (runtimeProfile === "production" || !isAbsolute(workspace)) {
      throw new Error("disposable-profile-directory-refused");
    }
    const host = currentApplicationDataHostFacts();
    const overlapsWorkspace = (path: string) => within(path, workspace) || within(workspace, path);
    const installedRoots = (["production", "staging", "development"] as const).map(profile => installedApplicationDataWorkspace(host, profile));
    if (installedRoots.some(overlapsWorkspace)) throw new Error("disposable-profile-overlaps-installed-profile");
    if (realpathSync(workspace) !== workspace || !lstatSync(workspace).isDirectory()) throw new Error("disposable-profile-directory-refused");
    for (const installed of installedRoots) {
      const live = statSync(installed, { bigint: true, throwIfNoEntry: false });
      if (live === undefined) continue;
      if (overlapsWorkspace(realpathSync(installed))) throw new Error("disposable-profile-overlaps-installed-profile");
      for (let path = workspace; path !== dirname(path); path = dirname(path)) {
        const { dev, ino } = statSync(path, { bigint: true });
        if (dev === live.dev && ino === live.ino) throw new Error("disposable-profile-aliases-installed-profile");
      }
    }
    const marker = lstatSync(join(workspace, DISPOSABLE_PROFILE_CLONE_MARKER));
    if (!marker.isFile() || marker.nlink !== 1 || marker.size !== 0) throw new Error("disposable-profile-marker-invalid");
    return workspace;
  } catch (cause) { throw new Error("disposable-profile-workspace-refused", { cause }); }
}

const requestedDisposableWorkspace = readDisposableProfileWorkspace();
export const disposableProfileWorkspace = requestedDisposableWorkspace === undefined
  ? undefined : validateDisposableProfileWorkspace(requestedDisposableWorkspace);
