import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";
import {
  UCPATH_UI_REGISTRY,
  auditUcpathUiEvidenceBindings,
  auditUcpathUiRegistry,
} from "../../../../../src/backend/systems/ucpath/driver/ui-registry.js";
import { canonicalJsonStringify } from "../../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../../src/rules/validation/sha256.js";
import bindings from "../../../../architecture/systems/fixtures/selector-evidence-bindings.json" with { type: "json" };

const registry = UCPATH_UI_REGISTRY;
const expectedDigest = "cffaf860f1bf5e65722b8623fc3c830b7294be39068768eb4778c09756636e99";

function assertRegistryDigest(candidate: typeof registry): void {
  assert.equal(sha256Hex(canonicalJsonStringify(candidate)), expectedDigest);
}

describe("UCPath UI registry rows", () => {
  it("preserves every registry section and its canonical contents", () => {
    assert.deepEqual({
      screens: registry.screens.length,
      elements: registry.elements.length,
      states: registry.states.length,
      observations: registry.observations.length,
      scenarios: registry.scenarios.length,
    }, { screens: 7, elements: 30, states: 10, observations: 4, scenarios: 7 });
    assertRegistryDigest(registry);
  });

  it("rejects a change to one selector recipe", () => {
    const element = registry.elements.find(({ locator }) => locator.kind === "css");
    assert.ok(element?.locator.kind === "css");
    const locator = { ...element.locator, selector: `${element.locator.selector} [data-changed]` };
    const elements = registry.elements.map((row) => row === element ? { ...row, locator } : row);

    assert.throws(() => assertRegistryDigest({ ...registry, elements }), { code: "ERR_ASSERTION" });
  });

  it("passes the registry and evidence binding audits", () => {
    const evidenceByRef = Object.fromEntries([
      "person-org.fixture.json",
      "person-org.live.json",
      "smart-hr-termination.fixture.json",
      "smart-hr-termination.live.json",
      "ss-smart-hr.fixture.json",
      "ss-smart-hr.live.json",
    ].map((file) => {
      const ref = `tests/support/fixtures/ui/ucpath/${file}`;
      const manifest: unknown = JSON.parse(readFileSync(new URL(`../../../../../${ref}`, import.meta.url), "utf8"));
      return [ref, manifest] as const;
    }));
    const portBindings = bindings.entries.filter(({ system }) => system === "ucpath");

    assert.deepEqual(auditUcpathUiRegistry(registry), []);
    assert.deepEqual(auditUcpathUiEvidenceBindings({ evidenceByRef, portBindings }), []);
  });
});
