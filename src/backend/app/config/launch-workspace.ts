import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { readPreviewRuntime, windowsLocalApplicationData } from "../../../models/config/secrets.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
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

function overlapsInstalledProfile(workspace: string, host: ApplicationDataHostFacts): boolean {
  const overlaps = (path: string) => within(path, workspace) || within(workspace, path);
  return RuntimeProfileSchema.options.some(profile => {
    const installed = installedApplicationDataWorkspace(host, profile);
    return overlaps(installed) || (statSync(installed, { throwIfNoEntry: false }) !== undefined && overlaps(realpathSync(installed)));
  });
}

export function validatePreviewRuntime(launch: PreviewRuntime, host: ApplicationDataHostFacts = currentApplicationDataHostFacts()): PreviewRuntime {
  const workspace = launch.storeDirectory;
  try {
    const temporary = realpathSync(tmpdir());
    if (!isAbsolute(workspace) || workspace === temporary || !within(temporary, workspace)
      || realpathSync(workspace) !== workspace || !lstatSync(workspace).isDirectory()) {
      throw new Error("preview-store-must-be-a-canonical-temporary-directory");
    }
    if (overlapsInstalledProfile(workspace, host)) throw new Error("preview-store-overlaps-installed-profile");
  } catch (cause) {
    throw new PreviewRuntimeRefusedError("storeDirectory", "requires an isolated temporary directory", { cause });
  }
  return launch;
}

/** The launch values a preview's own processes were started with; installed runtimes never call this. */
export function previewRuntimeFromEnvironment(): PreviewRuntime | undefined {
  const raw = readPreviewRuntime();
  if (raw === undefined) return undefined;
  let input: unknown;
  try { input = JSON.parse(raw); }
  catch { throw new PreviewRuntimeRefusedError("launch", "invalid launch JSON"); }
  return validatePreviewRuntime(definePreviewRuntime(input));
}

export function previewViteCacheDirectory(launchNonce: string): string {
  const name = createHash("sha256").update(launchNonce).digest("hex");
  return join(realpathSync(tmpdir()), `relay-preview-vite-${name}`);
}
