import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { auditRuntimeEnvironmentInventory,isRegisteredEnvironmentKey,RUNTIME_ENVIRONMENT_REGISTRY,RuntimeEnvironmentExactSpecSchema } from "../../../src/models/runtime/runtime-environment.js";

describe("runtime environment inventory", () => {
  it("is bidirectionally complete for config, secret, family, and model environment inputs", () => {
    assert.deepEqual(auditRuntimeEnvironmentInventory(RUNTIME_ENVIRONMENT_REGISTRY), []);
    assert.equal(Object.isFrozen(RUNTIME_ENVIRONMENT_REGISTRY.exact), true);
  });

  it("registers the canonical accessor for the picker's exact SystemRoot process mechanic", () => {
    assert.deepEqual(RUNTIME_ENVIRONMENT_REGISTRY.exact.find(spec => spec.key === "SystemRoot"), {
      key: "SystemRoot", classification: "non-secret-config", disposition: "active", channel: "process-mechanics",
      owner: "src/models/config/secrets.ts", documented: true,
    });
    assert.deepEqual(RUNTIME_ENVIRONMENT_REGISTRY.exactReaderOwners.find(reader => reader.key === "SystemRoot"),
      { key: "SystemRoot", paths: ["src/models/config/secrets.ts"] });
    assert.equal(isRegisteredEnvironmentKey("SystemRoot"), true);
  });

  it("rejects an unapproved active process mechanic even with the picker registration present", () => {
    const unknown = { ...RUNTIME_ENVIRONMENT_REGISTRY, exact: [...RUNTIME_ENVIRONMENT_REGISTRY.exact,
      { key: "UNAPPROVED_OS_ROOT", classification: "non-secret-config", disposition: "active", channel: "process-mechanics",
        owner: "src/models/config/secrets.ts", documented: false }] };
    assert.match(auditRuntimeEnvironmentInventory(unknown).join("\n"),
      /UNAPPROVED_OS_ROOT retains forbidden active process-mechanics environment ownership/u);
  });

  it.each([
    ["owner", { owner: "src/models/config/host-display.ts" }],
    ["channel", { channel: "config-default", owner: "src/models/config/host-display.ts" }],
    ["classification", { classification: "secret" }],
  ] as const)("refuses changes to the SystemRoot %s", (_label, mutation) => {
    const changed = { ...RUNTIME_ENVIRONMENT_REGISTRY, exact: RUNTIME_ENVIRONMENT_REGISTRY.exact.map(spec =>
      spec.key === "SystemRoot" ? { ...spec, ...mutation } : spec) };
    assert.match(auditRuntimeEnvironmentInventory(changed).join("\n"),
      /SystemRoot must retain the canonical accessor's non-secret process-mechanics ownership/u);
  });

  it("requires the exact canonical reader without additional production owners", () => {
    for (const paths of [["src/backend/transports/http/native-path-picker.ts"], ["src/models/config/host-display.ts"],
      ["src/models/config/secrets.ts", "src/models/config/host-display.ts"]]) {
      const changed = { ...RUNTIME_ENVIRONMENT_REGISTRY,
        exactReaderOwners: RUNTIME_ENVIRONMENT_REGISTRY.exactReaderOwners.map(reader =>
          reader.key === "SystemRoot" ? { ...reader, paths } : reader) };
      assert.match(auditRuntimeEnvironmentInventory(changed).join("\n"), /SystemRoot exact reader must be solely the canonical environment accessor/u);
    }
  });

  it("keeps mixed-case spelling closed to the exact SystemRoot key", () => {
    const spec = RUNTIME_ENVIRONMENT_REGISTRY.exact.find(candidate => candidate.key === "SystemRoot");
    assert.ok(spec);
    for (const key of ["Systemroot", "SystemRootExtra"]) {
      assert.equal(RuntimeEnvironmentExactSpecSchema.safeParse({ ...spec, key }).success, false);
      assert.equal(isRegisteredEnvironmentKey(key), false);
    }
  });

  it("refuses removal of the required SystemRoot registration", () => {
    const missing = { ...RUNTIME_ENVIRONMENT_REGISTRY,
      exact: RUNTIME_ENVIRONMENT_REGISTRY.exact.filter(spec => spec.key !== "SystemRoot"),
      exactReaderOwners: RUNTIME_ENVIRONMENT_REGISTRY.exactReaderOwners.filter(reader => reader.key !== "SystemRoot") };
    assert.match(auditRuntimeEnvironmentInventory(missing).join("\n"),
      /SystemRoot must retain the canonical accessor's non-secret process-mechanics ownership/u);
  });

  it("rejects missing migrated settings and stale model environment metadata", () => {
    const withoutConfig = {
      ...RUNTIME_ENVIRONMENT_REGISTRY,
      exact: RUNTIME_ENVIRONMENT_REGISTRY.exact.filter(({ key }) => key !== "HRAUTO_NAVIGATION_RETRIES"),
    };
    assert.equal(
      auditRuntimeEnvironmentInventory(withoutConfig).some((violation) => violation.includes(
        "migrated settings environment HRAUTO_NAVIGATION_RETRIES is not explicitly refused",
      )),
      true,
    );

  });

  it("classifies the release Git environment check as release tooling admission", () => {
    assert.deepEqual(RUNTIME_ENVIRONMENT_REGISTRY.computedReaders.filter(reader => reader.classification === "release-tooling")
      .map(({ path, owner, enclosingSymbol, accessKind, occurrenceCount, expressionFingerprint, targets }) => ({ path, owner, enclosingSymbol, accessKind,
        occurrenceCount, expressionFingerprint,
        boundary: targets.kind === "bulk-pass-through" ? targets.boundary : targets.kind })), [{
      path: "scripts/dev/relay-start.ts", owner: "scripts/dev/relay-start.ts", enclosingSymbol: "assertGitEnvironment", accessKind: "bulk",
      occurrenceCount: 1, expressionFingerprint: "e4db44daa6ead5a1e592c02fa32cfe50b23a07fb388949c32664a0ea298f82ea",
      boundary: "secure-local-environment-admission",
    }]);
  });

  it.each([
    ["a test-only classification", "scripts/dev/relay-start.ts", { classification: "test-only" }],
    ["another enclosing symbol", "scripts/dev/relay-start.ts", { enclosingSymbol: "gitInCheckout" }],
    ["another source", "scripts/dev/relay-start.ts", { path: "scripts/release/production.ts", owner: "scripts/release/production.ts" }],
    ["the former reader path", "scripts/dev/relay-start.ts", { path: "scripts/release/tooling-tree.ts", owner: "scripts/release/tooling-tree.ts" }],
    ["another boundary", "scripts/dev/relay-start.ts", { targets: { kind: "bulk-pass-through", boundary: "xcode-tool-child", reason: "sample" } }],
    ["a dashboard launcher claim", "scripts/dev/dashboard.ts", { classification: "release-tooling" }],
  ] as const)("refuses release environment admission with %s", (_label, path, mutation) => {
    const changed = { ...RUNTIME_ENVIRONMENT_REGISTRY, computedReaders: RUNTIME_ENVIRONMENT_REGISTRY.computedReaders.map(reader =>
      reader.path === path ? { ...reader, ...mutation } : reader) };
    assert.deepEqual(auditRuntimeEnvironmentInventory(changed), ["runtime environment registry failed strict parsing"]);
  });

  it("reports inventory faults in registry, ownership, migration and reader order", () => {
    const owner = "src/models/config/secrets.ts";
    const removed = ["SystemRoot", "RELAY_PARENT_BUILD_ID", "HRAUTO_NAVIGATION_RETRIES"];
    const broken = { ...RUNTIME_ENVIRONMENT_REGISTRY,
      exact: [
        ...RUNTIME_ENVIRONMENT_REGISTRY.exact.filter(spec => !removed.includes(spec.key)).map(spec =>
          spec.key === "LOCALAPPDATA" ? { ...spec, owner: "src/models/config/host-display.ts" } : spec),
        { key: "SAMPLE_FAMILY2", classification: "retired-in-target", disposition: "retired-in-target", reason: "sample", documented: false },
      ],
      families: [{ prefix: "SAMPLE_FAMILY", maximum: 3, classification: "secret", disposition: "active", owners: ["src/sample.ts"] }],
      exactReaderOwners: [...RUNTIME_ENVIRONMENT_REGISTRY.exactReaderOwners, { key: "LOCALAPPDATA", paths: [owner] }] };
    assert.deepEqual(auditRuntimeEnvironmentInventory(broken), [
      "duplicate exact reader ownership entries: LOCALAPPDATA",
      "exact environment key SAMPLE_FAMILY2 overlaps family SAMPLE_FAMILY",
      "SystemRoot must retain the canonical accessor's non-secret process-mechanics ownership",
      "RELAY_PARENT_BUILD_ID must retain the canonical accessor's non-secret process-mechanics ownership",
      `LOCALAPPDATA is owned by src/models/config/host-display.ts; expected ${owner}`,
      `active secret family SAMPLE_FAMILY must be owned solely by ${owner}`,
      "migrated settings environment HRAUTO_NAVIGATION_RETRIES is not explicitly refused",
      "exact reader ownership references unknown environment key SystemRoot",
      "exact reader ownership references unknown environment key RELAY_PARENT_BUILD_ID",
      `computed reader ${owner} targets unknown exact key HRAUTO_NAVIGATION_RETRIES`,
      `computed reader ${owner} targets unknown exact key HRAUTO_NAVIGATION_RETRIES`,
    ]);
  });
});
