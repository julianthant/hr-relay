import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { resolveConfigWithProvenance } from "../../../src/backend/app/config/resolve.js";
import { defaultRuntimePaths } from "../../../src/backend/app/config/runtime-paths.js";
import { ConfigSchema, DEFAULT_DISPLAY } from "../../../src/models/config/schema.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";

it.each(["Relay", "Relay-development", "Relay-staging"])("keeps ordinary %s settings unchanged when a demo flag is present", namespace => {
  const stateRoot = join(tmpdir(), namespace, ".tracker", "data", "profiles", "00000000-0000-4000-8000-000000000001");
  const pair = { stateRoot, artifactRoot: join(stateRoot, "artifacts") };
  const expected = ConfigSchema.parse({ paths: defaultRuntimePaths(pair), display: DEFAULT_DISPLAY });
  const baseline = resolveConfigWithProvenance({}, { primaryDisplay: null }, undefined, pair);
  vi.stubEnv("RELAY_DOCS_DEMO", "1");
  try {
    const loaded = resolveConfigWithProvenance({}, { primaryDisplay: null }, undefined, pair);
    expect(JSON.stringify(loaded)).toBe(JSON.stringify(baseline));
    expect(loaded.config).toEqual(expected);
    expect(loaded.fingerprint).toBe(sha256Hex(canonicalJsonStringify(expected)));
  } finally { vi.unstubAllEnvs(); }
});
