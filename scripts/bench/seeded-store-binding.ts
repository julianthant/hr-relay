import { basename } from "node:path";

export const SEEDED_STORE_PREFIX = "relay-bench-seeded-";

export function isSeededStoreWorkspace(directory: string): boolean {
  return basename(directory).startsWith(SEEDED_STORE_PREFIX);
}

export async function bindSeededWorkspace(directory: string): Promise<string> {
  const [{ runtimeProfile, useCopySigninFixtureWorkspace, copySigninFixtureWorkspace }, { validateSeededStoreDirectory: validatePreviewStoreDirectory }] = await Promise.all([
    import("../../src/backend/app/config/runtime-isolation.js"), import("../../src/backend/app/config/launch-workspace.js"),
  ]);
  if (runtimeProfile !== "development" || !isSeededStoreWorkspace(directory)) throw new Error("seeded-store-binding-refused");
  if (copySigninFixtureWorkspace() === directory) return directory;
  validatePreviewStoreDirectory(directory);
  useCopySigninFixtureWorkspace(directory);
  return directory;
}
