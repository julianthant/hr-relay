import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { readDisposableProfileWorkspace, readRuntimeProfile } from "../../../models/config/secrets.js";
import { defineRuntimeIsolation, RuntimeProfileSchema, type RuntimeProfile } from "../../../models/config/define-runtime-isolation.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../storage/configuration/duo-signing.js";

import { readRegistry } from "./branch-registry.js";
import { runtimeBranch, branchProfilesRoot, currentApplicationDataHostFacts, installedApplicationDataWorkspace, within, type ApplicationDataHostFacts } from "./launch-workspace.js";

export const runtimeProfile = readRuntimeProfile();

export const rebuildRuntimeIsolation = defineRuntimeIsolation({
  stateRoot: ".tracker/data",
  artifactRoot: ".tracker/data/artifacts",
  backendPort: 3938,
  lockPort: 3939,
  frontendPort: 5174,
  processLockRoot: ".tracker/data/locks",
  browserProfileRoot: ".tracker/data/browsers",
  browserSessionNamespace: "hrauto-rebuild",
}, runtimeProfile, runtimeBranch);

let fixtureWorkspace: string | undefined;

export function copySigninFixtureWorkspace(): string | undefined { return fixtureWorkspace; }

export function useCopySigninFixtureWorkspace(workspace: string): void {
  if (runtimeProfile === "production" || runtimeBranch !== undefined || fixtureWorkspace !== undefined || disposableProfileWorkspace !== undefined) throw new Error("copy-signin-target-refused");
  fixtureWorkspace = workspace;
}

export function applicationDataWorkspace(host?: ApplicationDataHostFacts, profile: RuntimeProfile = runtimeProfile): string {
  if (host === undefined && profile === runtimeProfile) {
    const workspace = runtimeBranch?.workspace ?? fixtureWorkspace ?? disposableProfileWorkspace;
    if (workspace !== undefined) return workspace;
  }
  return installedApplicationDataWorkspace(host ?? currentApplicationDataHostFacts(), profile);
}

function assertSeparateWorkspace(workspace: string, installedRoots: readonly string[], overlapsWorkspace: (path: string) => boolean) {
  for (const installed of installedRoots) {
    const live = statSync(installed, { bigint: true, throwIfNoEntry: false });
    if (live === undefined) continue;
    if (overlapsWorkspace(realpathSync(installed))) throw new Error("disposable-profile-overlaps-installed-profile");
    for (let path = workspace; path !== dirname(path); path = dirname(path)) {
      const { dev, ino } = statSync(path, { bigint: true });
      if (dev === live.dev && ino === live.ino) throw new Error("disposable-profile-aliases-installed-profile");
    }
  }
}

function assertCopyDirectory(workspace: string, host: ApplicationDataHostFacts, role: "source" | "temporary" | "destination"): void {
  const overlaps = (path: string) => within(path, workspace) || within(workspace, path);
  const branches = branchProfilesRoot(host);
  const roots = RuntimeProfileSchema.options
    .filter(profile => role !== "source" || profile !== "development")
    .map(profile => installedApplicationDataWorkspace(host, profile));
  roots.push(branches);
  if (roots.some(overlaps)) throw new Error("disposable-profile-overlaps-installed-profile");
  if (role !== "source" && (realpathSync(workspace) !== workspace || !lstatSync(workspace).isDirectory())) {
    throw new Error("disposable-profile-directory-refused");
  }
  assertSeparateWorkspace(workspace, roots, overlaps);
  const registered = readRegistry(branches).map(row => join(branches, row.binding.folder));
  assertSeparateWorkspace(workspace, registered, role === "temporary" ? path => within(path, workspace) : overlaps);
}

export function developmentCopySource(host: ApplicationDataHostFacts): string {
  const source = installedApplicationDataWorkspace(host, "development");
  if (!lstatSync(source, { bigint: true }).isDirectory() || realpathSync(source) !== source) {
    throw new Error("disposable-upgrade-source-refused");
  }
  assertCopyDirectory(source, host, "source");
  return source;
}

export function assertDisposableDirectory(workspace: string, host: ApplicationDataHostFacts, role: "temporary" | "destination" = "destination"): void {
  assertCopyDirectory(workspace, host, role);
}

function validateDisposableProfileWorkspace(workspace: string): string {
  try {
    if (runtimeProfile === "production" || !isAbsolute(workspace)) {
      throw new Error("disposable-profile-directory-refused");
    }
    assertDisposableDirectory(workspace, currentApplicationDataHostFacts());
    const marker = lstatSync(join(workspace, DISPOSABLE_PROFILE_CLONE_MARKER));
    if (!marker.isFile() || marker.nlink !== 1 || marker.size !== 0) throw new Error("disposable-profile-marker-invalid");
    return workspace;
  } catch (cause) { throw new Error("disposable-profile-workspace-refused", { cause }); }
}

const requestedDisposableWorkspace = readDisposableProfileWorkspace();
export const disposableProfileWorkspace = requestedDisposableWorkspace === undefined
  ? undefined : validateDisposableProfileWorkspace(requestedDisposableWorkspace);
