import { isBackendEntrypoint } from "../../src/backend/app/host/backend-entry.js";

export async function runSecureEnvironmentEntrypoint(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  // The build id is frozen before the application graph loads, so it names the code this process runs.
  const { captureBuildId } = await import("../../src/backend/runtime/build-id.js");
  captureBuildId();
  const { runSecureEnvironmentBootstrap } = await import("../../src/backend/app/bootstrap/secure-env-bootstrap.js");
  await runSecureEnvironmentBootstrap(args);
}

if (isBackendEntrypoint(import.meta.url)) {
  await runSecureEnvironmentEntrypoint();
}
