import assert from "node:assert/strict";
import { z } from "zod";
import { SpanAuthorityReconciliationSchema } from "../../../src/models/storage/storage-status.js";
import { auditD331ServedLeafDispositions, auditSurfaceOrigins, decidableLeaves, D331_SERVED_LEAF_DISPOSITIONS, REDACTION_SURFACES, SURFACE_LEAF_ORIGINS, SURFACE_MODULE_DISPOSITIONS } from "./helpers/redaction-surface-audit.js";

export function checkSettingsLeaves(): void {
  const violations = auditD331ServedLeafDispositions(D331_SERVED_LEAF_DISPOSITIONS);
  assert.deepEqual(violations, [], `served-settings disposition audit:\n  ${violations.join("\n  ")}`);
}

export function checkSettingsClasses(): void {
  const omitted = D331_SERVED_LEAF_DISPOSITIONS.filter((entry) =>
    entry.surface !== "protected-settings-readback" || entry.path !== "entries.ucpathPassword.valueId");
  assert.equal(omitted.length, D331_SERVED_LEAF_DISPOSITIONS.length - 1);
  assert.deepEqual(auditD331ServedLeafDispositions(omitted), [
    "protected-settings-readback|entries.ucpathPassword.valueId: carries no served-settings disposition "
    + "(ProtectedSettingsNameSchema × ProtectedSettingsPresenceSchema)",
  ]);

  const wrongClass = D331_SERVED_LEAF_DISPOSITIONS.map((entry) => entry.surface === "host-display"
    && entry.path === "display.screenWidth.effectiveValue"
    ? { ...entry, valueClass: "closed-literal" as const }
    : entry);
  assert.deepEqual(auditD331ServedLeafDispositions(wrongClass), [
    "host-display|display.screenWidth.effectiveValue: closed-literal contradicts identifier-free "
    + "(EditableSettingsWireSchema effectiveValue is the active resolved display fact)",
  ]);

  const unreviewedClass = D331_SERVED_LEAF_DISPOSITIONS.map((entry) => entry.surface === "frontend-bootstrap"
    ? { ...entry, valueClass: "captured-value" }
    : entry);
  const unreviewedViolations = auditD331ServedLeafDispositions(unreviewedClass);
  assert.ok(unreviewedViolations.some((violation) => violation.includes("settings disposition row")));
  assert.ok(unreviewedViolations.some((violation) =>
    violation.includes("frontend-bootstrap|protectedSchemaHash: carries no served-settings disposition")));
}

export function checkDoctorLeaves(): void {
  const doctor = D331_SERVED_LEAF_DISPOSITIONS.filter(({ surface }) => surface === "protected-settings-doctor");
  assert.equal(doctor.length, 5);
  for (const omitted of doctor) {
    const remaining = D331_SERVED_LEAF_DISPOSITIONS.filter((entry) => entry !== omitted);
    const violations = auditD331ServedLeafDispositions(remaining);
    assert.equal(violations.length, 1);
    assert.ok(violations[0]?.includes(`protected-settings-doctor|${omitted.path}: carries no`));
  }
}

export function checkSurfaceMembership(): void {

  assert.ok(REDACTION_SURFACES.length >= 20, "the surface registry collapsed");
  assert.ok(SURFACE_LEAF_ORIGINS.length >= 200, "the disposition table collapsed");
  const audited = REDACTION_SURFACES.flatMap((surface) => decidableLeaves(surface.schema));
  assert.ok(audited.length >= 200, "the audit walked almost no leaves");
  const egressClasses = new Set(REDACTION_SURFACES.map(({ egress }) => egress));
  assert.deepEqual([...egressClasses].sort(), ["durable-authority", "durable-file", "operator-loopback", "os-notification", "process-egress"], "every remaining egress class must have at least one registered surface");
}

export function checkDiagnostics(): void {
  const canonicalEid = "10873698";
  const sensitiveDetail = {
    state: "degraded",
    streamRunCount: 1,
    liveRunCount: 0,
    deleted: [],
    problems: [{
      state: "malformed",
      runId: "11111111-1111-4111-8111-111111111111",
      table: "span_stream",
      summary: `span root contained EID ${canonicalEid}`,
    }],
  };
  assert.equal(SpanAuthorityReconciliationSchema.safeParse({
    ...sensitiveDetail,
    problems: sensitiveDetail.problems.map((problem) => ({ ...problem, summary: "span root has a malformed identity" })),
  }).success, true, "the control must be a valid rich span_stream wire arm");
  assert.deepEqual(SpanAuthorityReconciliationSchema.parse(sensitiveDetail), sensitiveDetail);
  assert.equal(SpanAuthorityReconciliationSchema.safeParse({
    state: "unavailable",
    cause: { code: "span-authority-unavailable", summary: "authority lookup failed strict validation" },
  }).success, true);
  assert.equal(SpanAuthorityReconciliationSchema.safeParse({
    state: "unavailable",
    cause: { code: "span-authority-unavailable", summary: `authority lookup failed for EID ${canonicalEid}` },
  }).success, true);
  assert.equal(SpanAuthorityReconciliationSchema.safeParse({state:"unavailable",cause:{code:"span-authority-unavailable",summary:""}}).success,false);
  assert.equal(SpanAuthorityReconciliationSchema.safeParse({...sensitiveDetail,undeclared:"not admitted"}).success,false);
}

export function checkOperationLeaves(): void {
  const currentLeaves = [
    "wire/activity-population|population[].title",
    "wire/activity-population-selected|browse.identity.browse.query",
    "wire/activity-population-selected|browse.rows[].title",
    "wire/activity-population-selected|browse.run.title",
    "wire/activity-population-export|selection.population[].title",
    "wire/activity-population-export|csv",
    "durable/failure-record|debug.stack",
    "durable/failure-record|debug.causes[]",
    "wire/run-detail-section|payload.value.display.observation",
    "wire/run-detail-section|payload.value.display.title",
    "wire/stream-envelope|rows[].value.value[].context.subject",
    "wire/stream-envelope|rows[].value.value[].context.workflow",
    "wire/workflow-explorer|workflows[].definitionPreview.groups[].key",
    "wire/workflow-explorer|workflows[].definitionPreview.groups[].label",
    "wire/workflow-explorer|workflows[].definitionPreview.reason",
  ];
  assert.equal(new Set(currentLeaves).size, currentLeaves.length);
  for (const identity of currentLeaves) {
    const remaining = SURFACE_LEAF_ORIGINS.filter(entry => `${entry.surface}|${entry.path}` !== identity);
    assert.equal(remaining.length, SURFACE_LEAF_ORIGINS.length - 1, identity);
    const violations = auditSurfaceOrigins(REDACTION_SURFACES, remaining);
    assert.equal(violations.length, 1, identity);
    assert.match(violations[0] ?? "", /carries no declared origin/u);
  }
}

export function checkWorkbookBoundaries(): void {
  const module = "src/models/dashboard/workbooks.ts";
  const surfaces = REDACTION_SURFACES.filter(surface => surface.module === module);
  assert.deepEqual(surfaces.map(surface => surface.id).sort(), [
    "durable/editable-workbook", "durable/saved-workbook", "durable/workbook-operation", "request/workbook-create",
    "request/workbook-operation", "request/workbook-reference", "request/workbook-save", "wire/editable-workbook", "wire/intake-command-result", "wire/saved-workbook",
    "wire/workbook-import-result", "wire/workbook-list", "wire/workbook-metadata",
    "wire/workbook-operation-receipt", "wire/workbook-reference", "wire/workbook-type",
  ]);
  assert.equal(SURFACE_MODULE_DISPOSITIONS.find(entry => entry.module === module)?.state, "audited");
  const origins = SURFACE_LEAF_ORIGINS.filter(entry => surfaces.some(surface => surface.id === entry.surface));
  assert.ok(origins.length > 100);
  for (const [surface, path] of [
    ['durable/workbook-operation', 'change.workbook.sheets[].rows[].cells[].value'],
    ['request/workbook-operation', 'values'],
    ['wire/workbook-operation-receipt', 'changes[].oldValue'],
    ['wire/workbook-operation-receipt', 'changes[].newValue'],
    ['wire/workbook-reference', 'rows[].matches[].values'],
    ['request/workbook-reference', 'keys[]'],
    ['wire/workbook-type', 'fields[]'],
  ] as const) assert.equal(SURFACE_LEAF_ORIGINS.find(entry => entry.surface === surface && entry.path === path)?.origin, 'captured-hr-value');
  for (const omitted of origins) {
    const remaining = SURFACE_LEAF_ORIGINS.filter(entry => entry !== omitted);
    assert.equal(remaining.length, SURFACE_LEAF_ORIGINS.length - 1);
    const violations = auditSurfaceOrigins(REDACTION_SURFACES, remaining);
    assert.equal(violations.length, 1, `${omitted.surface}|${omitted.path}`);
    assert.match(violations[0] ?? "", /carries no declared origin/u);
  }
  for (const egress of ["process-egress", "os-notification"] as const) {
    const moved = surfaces.map(surface => ({ ...surface, egress }));
    const violations = auditSurfaceOrigins(moved, origins);
    assert.ok(violations.some(problem => problem.includes("cells[].value") && problem.includes("may not carry at all")));
    assert.ok(violations.some(problem => problem.includes("request.payload.correctedValue") && problem.includes("may not carry at all")));
  }
  const added = surfaces.map(surface => surface.id === "wire/saved-workbook"
    ? { ...surface, schema: z.strictObject({ snapshot: surface.schema, unclassified: z.string() }) } : surface);
  assert.ok(auditSurfaceOrigins(added, origins).some(problem => problem.includes('leaf "unclassified"')));
}

function checkWorkbookIdentifiers(): void {
  const sensitivePaths = ["sheets[].id", "sheets[].rows[].id", "sheets[].columnBindings[].id", "sheets[].columnBindings[].fieldId"];
  for (const [surface, prefix] of [
    ["durable/editable-workbook", ""], ["wire/editable-workbook", ""],
    ["durable/saved-workbook", "workbook."], ["wire/saved-workbook", "workbook."],
    ["request/workbook-create", "workbook."], ["request/workbook-save", "workbook."],
  ] as const) {
    for (const path of sensitivePaths) {
      assert.equal(SURFACE_LEAF_ORIGINS.find(entry => entry.surface === surface && entry.path === `${prefix}${path}`)?.origin, "captured-hr-value", `${surface}|${prefix}${path}`);
    }
  }
  checkWorkbookListOrigins();
}

function checkWorkbookListOrigins(): void {
  const listOrigins = SURFACE_LEAF_ORIGINS.filter(entry => entry.surface === "wire/workbook-list");
  for (const path of ["name", "typeId", "sheets[].name", "sheets[].columns[]", "sheets[].columnBindings[].id",
    "sheets[].columnBindings[].sourceHeader", "sheets[].columnBindings[].fieldId"]) {
    assert.equal(listOrigins.find(entry => entry.path === `[].${path}`)?.origin, "captured-hr-value", `wire/workbook-list|[].${path}`);
  }
  assert.equal(listOrigins.find(entry => entry.path === "[].libraryId")?.origin, "repository-authored", "wire/workbook-list|[].libraryId");
}

function checkLibraryAndReasonOrigins(): void {
  for (const surface of ["durable/editable-workbook", "wire/editable-workbook", "request/workbook-create", "request/workbook-save"]) {
    const path = `${surface.startsWith("request/") ? "workbook." : ""}libraryId`;
    assert.equal(SURFACE_LEAF_ORIGINS.find(entry => entry.surface === surface && entry.path === path)?.origin, "captured-hr-value");
  }
  for (const [surface, path] of [["wire/intake-session", "exclusions[].reason"], ["wire/intake-command-result", "request.payload.reason"], ["wire/intake-command-result", "request.reason"], ["wire/worker-command-result", "request.reason"]]) {
    assert.equal(SURFACE_LEAF_ORIGINS.find(entry => entry.surface === surface && entry.path === path)?.origin, "operator-authored", `${surface}|${path}`);
  }
  for (const path of ["rerun.diff.changedInputs[].afterInput", "rerun.diff.changedInputs[].beforeInput"]) {
    assert.equal(SURFACE_LEAF_ORIGINS.find(entry => entry.surface === "wire/intake-session" && entry.path === path)?.origin, "captured-hr-value", path);
  }
  for (const surface of ["durable/saved-workbook", "wire/saved-workbook"]) {
    for (const path of ["libraryId", "workbook.libraryId"]) {
      assert.equal(SURFACE_LEAF_ORIGINS.find(entry => entry.surface === surface && entry.path === path)?.origin, "repository-authored", `${surface}|${path}`);
    }
  }
}

export function checkWorkbookCustody(): void {
  const module = "src/models/dashboard/workbooks.ts";
  const surfaces = REDACTION_SURFACES.filter(surface => surface.module === module || surface.id === "wire/intake-session");
  checkWorkbookIdentifiers();
  checkLibraryAndReasonOrigins();
  const origins = SURFACE_LEAF_ORIGINS.filter(entry => surfaces.some(surface => surface.id === entry.surface));
  for (const egress of ["process-egress", "os-notification"] as const) {
    const violations = auditSurfaceOrigins(surfaces.map(surface => ({ ...surface, egress })), origins);
    for (const entry of origins.filter(entry => entry.origin !== "repository-authored")) {
      assert.ok(violations.some(problem => problem.startsWith(`${entry.surface} (${egress}) leaf "${entry.path}"`) && problem.includes("may not carry at all")), `${egress}|${entry.surface}|${entry.path}`);
    }
  }
}
