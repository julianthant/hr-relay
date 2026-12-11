import { afterEach, expect, it, vi } from "vitest";
import { benchServeEnvironment } from "../../../scripts/bench/clone-browser.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";

afterEach(() => { vi.unstubAllEnvs(); });

it.each([
  [false, "/tmp/relay-bench-run-abc"],
  [true, undefined],
])("binds the served store as a disposable clone only outside seeded runs (seeded %s)", (seeded, disposable) => {
  vi.stubEnv(RUNTIME_PROFILE_ENV, "development");
  vi.stubEnv(DISPOSABLE_PROFILE_WORKSPACE_ENV, "/tmp/relay-bench-snapshot-abc");
  const environment = benchServeEnvironment("/tmp/relay-bench-run-abc", seeded);
  expect(environment[RUNTIME_PROFILE_ENV]).toBe("development");
  expect(environment[DISPOSABLE_PROFILE_WORKSPACE_ENV]).toBe(disposable);
});
