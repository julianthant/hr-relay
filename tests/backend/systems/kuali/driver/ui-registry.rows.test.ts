import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";
import {
  KUALI_UI_REGISTRY,
  auditKualiUiEvidenceBindings,
  auditKualiUiRegistry,
} from "../../../../../src/backend/systems/kuali/driver/ui-registry.js";
import { KUALI_RRSS_SAVE_BUTTON } from "../../../../../src/models/ui/kuali-rrss-document.js";
import { canonicalJsonStringify } from "../../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../../src/rules/validation/sha256.js";
import bindings from "../../../../architecture/systems/fixtures/selector-evidence-bindings.json" with { type: "json" };

const REGISTRY_DIGEST = "51bc8c8f6f0c95580a0dfe1af31fc30e15b99a4af559c51eacaf9eb2dc20bf13";

describe("Kuali UI registry rows", () => {
  it("preserves the count in each registry section", () => {
    const { screens, elements, states, observations, scenarios } = KUALI_UI_REGISTRY;
    assert.deepEqual(
      {
        screens: screens.length,
        elements: elements.length,
        states: states.length,
        observations: observations.length,
        scenarios: scenarios.length,
      },
      { screens: 2, elements: 20, states: 4, observations: 5, scenarios: 5 },
    );
  });

  it("preserves every row's canonical data", () => {
    assert.equal(sha256Hex(canonicalJsonStringify(KUALI_UI_REGISTRY)), REGISTRY_DIGEST);
  });

  it("detects a change to the Save selector recipe with the same row counts", () => {
    const elements = KUALI_UI_REGISTRY.elements.map((element) =>
      element.id === KUALI_RRSS_SAVE_BUTTON && element.locator.kind === "role-exact-name"
        ? { ...element, locator: { ...element.locator, name: "Save changes" } }
        : element);
    const changed = { ...KUALI_UI_REGISTRY, elements };
    assert.notEqual(sha256Hex(canonicalJsonStringify(changed)), REGISTRY_DIGEST);
  });

  it("passes the registry audit", () => {
    assert.deepEqual(auditKualiUiRegistry(), []);
  });

  it("passes the evidence bindings audit using the committed manifests and port map", () => {
    const evidenceByRef = Object.fromEntries(
      ["rrss-document", "separation-document", "action-list"].flatMap((surface) =>
        ["fixture", "live"].map((kind) => {
          const ref = `tests/support/fixtures/ui/kuali/${surface}.${kind}.json`;
          const manifest: unknown = JSON.parse(readFileSync(new URL(`../../../../../${ref}`, import.meta.url), "utf8"));
          return [ref, manifest] as const;
        })),
    );
    const portBindings = bindings.entries.flatMap((entry) => {
      if (entry.system !== "kuali" || entry.disposition !== "ported"
        || entry.semanticKind !== "element" || !("canonicalId" in entry)) return [];
      const { system, legacyKey, disposition, semanticKind, canonicalId, evidence } = entry;
      return [{ system, legacyKey, disposition, semanticKind, canonicalId, evidence }];
    });
    assert.deepEqual(auditKualiUiEvidenceBindings({ evidenceByRef, portBindings }), []);
  });
});
