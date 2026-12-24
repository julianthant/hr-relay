import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { RunPanelBatchSchema } from "../../../src/models/dashboard/run-panel-batch.js";
import { EditableSettingsWireSchema } from "../../../src/models/dashboard/settings-editor.js";
import { DashboardStreamEnvelopeSchema } from "../../../src/models/dashboard/subscription.js";
import { auditRedactedProducers, decidableLeaves, REDACTION_SURFACES, redactedProducerSites, SURFACE_LEAF_ORIGINS } from "./helpers/redaction-surface-audit.js";

test.each([
  { id: "wire/run-detail", file: "run-detail", schema: RunDetailWireSchema },
  { id: "wire/run-detail-section", file: "run-detail", schema: RunDetailSectionResponseSchema },
  { id: "wire/run-panel-batch", file: "run-panel-batch", schema: RunPanelBatchSchema },
  { id: "wire/editable-settings", file: "settings-editor", schema: EditableSettingsWireSchema },
  { id: "wire/stream-envelope", file: "subscription", schema: DashboardStreamEnvelopeSchema },
])("registers $id with its actual loopback schema", ({ id, file, schema }) => {
  const surfaces = REDACTION_SURFACES.filter((surface) => surface.id === id);
  assert.equal(surfaces.length, 1, id);
  assert.equal(surfaces[0]?.module, `src/models/dashboard/${file}.ts`);
  assert.equal(surfaces[0]?.egress, "operator-loopback");
  assert.equal(surfaces[0]?.schema, schema);
});

test.each([
  {
    name: "Run Detail title",
    origin: "captured-hr-value",
    leaves: [
      ["wire/run-detail", "header.title"],
      ["wire/stream-envelope", "rows[].value.detail.header.title"],
      ["wire/run-panel-batch", "[].detail.header.title"],
    ],
  },
  {
    name: "logs and committed notes",
    origin: "external-text",
    leaves: [
      ["wire/run-detail-section", "payload.notes[].message"],
      ["wire/stream-envelope", "rows[].value.sections[].payload.notes[].message"],
      ["wire/stream-envelope", "rows[].value.logs.rows[].note.message"],
      ["wire/stream-envelope", "notes[].message"],
      ["wire/run-panel-batch", "[].sections[].payload.notes[].message"],
      ["wire/run-panel-batch", "[].logs.rows[].note.message"],
    ],
  },
  {
    name: "editable Settings effective value",
    origin: "operator-authored",
    leaves: [
      ["wire/editable-settings", "sections[].leaves[].effectiveValue"],
      ["wire/stream-envelope", "rows[].value.value.sections[].leaves[].effectiveValue"],
    ],
  },
  {
    name: "listed notification subject",
    origin: "captured-hr-value",
    leaves: [
      ["wire/stream-envelope", "publication.notification.context.subject"],
      ["wire/stream-envelope", "listed.context.subject"],
    ],
  },
  {
    name: "listed notification summary",
    origin: "repository-authored",
    leaves: [
      ["wire/stream-envelope", "publication.notification.summary"],
      ["wire/stream-envelope", "listed.summary"],
    ],
  },
  {
    name: "notification target's corrected intake value",
    origin: "captured-hr-value",
    leaves: [
      ["wire/intake-command-result", "request.payload.correctedValue"],
      ["wire/stream-envelope", "target.request.payload.correctedValue"],
    ],
  },
] as const)("preserves the origin of $name in every registered copy", ({ leaves, origin }) => {
  for (const [surface, path] of leaves) {
    const registration = REDACTION_SURFACES.find(({ id }) => id === surface);
    assert.ok(registration, surface);
    const key = `${surface}|${path}`;
    assert.ok(decidableLeaves(registration.schema).some((leaf) => leaf.path === path), key);
    const dispositions = SURFACE_LEAF_ORIGINS.filter((entry) => entry.surface === surface && entry.path === path);
    assert.deepEqual(dispositions, [{ surface, path, origin }], key);
  }
});

test.each([
  ["wire/stream-envelope", "rows[].value.logs."],
  ["wire/run-panel-batch", "[].logs."],
] as const)("keeps every audited note origin on %s log rows", (surface, prefix) => {
  const source = "payload.notes[].";
  const notes = SURFACE_LEAF_ORIGINS.filter(entry => entry.surface === "wire/run-detail-section" && entry.path.startsWith(source));
  assert.ok(notes.length >= 6);
  for (const { path, origin } of notes) {
    const target = prefix + "rows[].note." + path.slice(source.length);
    assert.deepEqual(SURFACE_LEAF_ORIGINS.filter(entry => entry.surface === surface && entry.path === target), [{ surface, path: target, origin }]);
  }
  assert.equal(SURFACE_LEAF_ORIGINS.some(entry => entry.surface === surface && entry.path.startsWith(prefix + "notes[]")), false);
});

test("reports every raw producer assignment when several share one source line", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "hrauto-redaction-same-line-"));
  try {
    writeFileSync(join(root, "leaky-producer.ts"), [
      "export function failurePage(page: { url(): string; title(): string }) {",
      "  return { urlRedacted: page.url(), titleRedacted: page.title() };",
      "}",
      "",
    ].join("\n"));
    const sites = redactedProducerSites(root);
    assert.deepEqual(sites.map(({ line, field }) => [line, field]), [[2, "urlRedacted"], [2, "titleRedacted"]]);
    assert.equal(auditRedactedProducers(sites).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
