import { join, resolve } from "node:path";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { rebuildRuntimeIsolation } from "../../../app/config/runtime-isolation.js";
import type { RuntimeLifetimeLock } from "../lifetime-lock.js";
import { lstatMaybe } from "../process-root.js";
import { fail, readStrict } from "./control-files.js";
import { assertKnownDefaults, equalPair, PairSchema } from "./root-ownership.js";

export const InstallationSchema = z.strictObject({ schemaVersion: z.literal(1), installationId: z.uuid(), workspace: z.string().min(1) });
export const LocatorSchema = z.strictObject({ schemaVersion: z.literal(3), installationId: z.uuid(), generation: z.literal(0) });
export const RuntimeLocatorSchema = LocatorSchema.extend(PairSchema.shape);
export type InstallationLocator = z.infer<typeof RuntimeLocatorSchema>;
const DefaultLayoutSourceLocatorSchema = z.discriminatedUnion("schemaVersion", [
  z.strictObject({ schemaVersion: z.literal(1), installationId: z.uuid(), generation: z.literal(0), ...PairSchema.shape }),
  z.strictObject({ schemaVersion: z.literal(2), installationId: z.uuid(), generation: z.literal(0), ...PairSchema.shape,
    stateRootGeneration: z.literal(0), artifactRootGeneration: z.literal(0) }),
  LocatorSchema,
]);
const defaultLayoutSources = new Map<string, RuntimeLifetimeLock>();

export function hasDefaultLayoutSource(workspace: string): boolean {
  return defaultLayoutSources.has(workspace);
}

export async function withDefaultLayoutSource<Result>(workspace: string, lifetime: RuntimeLifetimeLock,
  run: () => Promise<Result>): Promise<Result> {
  lifetime.assertExclusiveWorkspaceTarget(workspace);
  if (defaultLayoutSources.has(workspace)) fail("fixed-layout-source-busy");
  defaultLayoutSources.set(workspace, lifetime);
  try { return await run(); }
  finally { defaultLayoutSources.delete(workspace); }
}
export function epochsOf(_locator: InstallationLocator): { state: number; artifact: number } {
  return { state: 0, artifact: 0 };
}
export function readInstallation(control: string, workspace: string): z.infer<typeof InstallationSchema> {
  const installed = readStrict(join(control, "installation.json"), InstallationSchema);
  if (installed.workspace !== workspace) fail("installation workspace mismatch");
  return installed;
}
export function equalLocator(left: InstallationLocator, right: InstallationLocator): boolean {
  return left.installationId === right.installationId && left.generation === right.generation
    && equalPair(left, right) && canonicalJsonStringify(epochsOf(left)) === canonicalJsonStringify(epochsOf(right));
}
export function rawLocator(control: string, workspace: string): InstallationLocator {
  const installation = readInstallation(control, workspace);
  if (!lstatMaybe(join(control, "locator.json"))) fail("installation locator missing; offline recovery required");
  const current = defaultLayoutSources.get(workspace);
  if (current !== undefined) { current.assertHeld(); current.bindWorkspace(workspace); }
  const persisted = current === undefined ? readStrict(join(control, "locator.json"), LocatorSchema)
    : readStrict(join(control, "locator.json"), DefaultLayoutSourceLocatorSchema);
  if (persisted.installationId !== installation.installationId) fail("locator installation mismatch");
  const pair = { stateRoot: resolve(workspace, rebuildRuntimeIsolation.stateRoot), artifactRoot: resolve(workspace, rebuildRuntimeIsolation.artifactRoot) };
  if (persisted.schemaVersion !== 3) assertKnownDefaults(workspace, persisted);
  return RuntimeLocatorSchema.parse({ schemaVersion: 3, installationId: persisted.installationId, generation: 0, ...pair });
}
