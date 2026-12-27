import assert from "node:assert/strict";
import { assertAssistantEgressOrigins, assistantToolEgress } from "./helpers/assistant-tool-egress.js";
import { ASSISTANT_PART_LEAF_ORIGINS, auditSurfaceOrigins, canariesIn, REDACTION_SURFACES, SURFACE_LEAF_ORIGINS, type RedactionSurface } from "./helpers/redaction-surface-audit.js";
import { personLookupDescriptor } from "../../support/helpers/registered-workflows.js";

function displayOrigins() {
  const reviewed: { surface: string; path: string; origin: string }[] = [];
  for (const [surface, prefix] of [
    ["wire/run-detail-section", "payload.rows[]"],
    ["wire/run-detail-section", "payload.observations[]"],
  ] as const) {
    for (const [suffix, origin] of [
      ["displayFields[].causal.declaration", "repository-authored"],
      ["displayFields[].causal.origin.path[]", "captured-hr-value"],
      ["displayFields[].causal.origin.spanPath", "repository-authored"],
      ["points[].origins[].origin.path[]", "captured-hr-value"],
      ["points[].origins[].origin.spanPath", "repository-authored"],
      ["points[].origins[].path[]", "captured-hr-value"],
    ] as const) reviewed.push({ surface, path: `${prefix}.${suffix}`, origin });
  }
  for (const prefix of ["workflows[].definitionPreview.groups[]", "workflows[].timeline[]"]) {
    for (const leaf of ["text", "value"]) reviewed.push({ surface: "wire/workflow-explorer", path: `${prefix}.operatorFields[].display.cases[].${leaf}`, origin: "repository-authored" });
  }
  return reviewed;
}

export function checkDisplayOrigins(): void {
  const reviewed = displayOrigins();
  assert.equal(reviewed.length, 16);
  for (const [surface, prefix] of [
    ["wire/queue-surface", ""],
    ["wire/dashboard-day", "queueSurfaces[]."],
    ["wire/stream-envelope", "payload.queueSurfaces[]."],
    ["wire/stream-envelope", "day.replacement."],
  ] as const) {
    for (const leaf of ["label", "value"]) {
      reviewed.push({ surface, path: `${prefix}personResults[].${leaf}`, origin: "captured-hr-value" });
    }
  }
  assert.equal(reviewed.length, 24);
  for (const expected of reviewed) {
    const entry = SURFACE_LEAF_ORIGINS.find(entry => entry.surface === expected.surface && entry.path === expected.path);
    assert.ok(entry, `${expected.surface}|${expected.path}`);
    assert.equal(entry.origin, expected.origin);
    assert.equal(auditSurfaceOrigins(REDACTION_SURFACES, SURFACE_LEAF_ORIGINS.filter(candidate => candidate !== entry)).length, 1);
    if (entry.origin === "captured-hr-value") {
      for (const egress of ["process-egress", "os-notification"] as const) {
        const surfaces: readonly RedactionSurface[] = REDACTION_SURFACES.filter(surface => surface.id === entry.surface).map(surface => ({ ...surface, egress }));
        assert.ok(auditSurfaceOrigins(surfaces, SURFACE_LEAF_ORIGINS).some(problem => problem.includes(entry.path) && problem.includes("may not carry at all")));
      }
    }
  }
  for (const group of personLookupDescriptor.timeline) for (const field of group.operatorFields ?? []) {
    if (field.display !== undefined) assert.deepEqual(canariesIn(JSON.stringify(field.display)), []);
  }
}

export function checkVersionNames(): void {
  const surface = REDACTION_SURFACES.find(surface => surface.id === 'durable/workbook-operation');
  const entry = SURFACE_LEAF_ORIGINS.find(entry => entry.surface === 'durable/workbook-operation' && entry.path === 'change.name');
  assert.ok(surface); assert.ok(entry);
  assert.equal(entry.origin, 'operator-authored');
  assert.match(entry.exception ?? '', /data-intake-and-edit-data\.md/u);
  const { exception: _exception, ...withoutException } = entry;
  const missing = auditSurfaceOrigins(REDACTION_SURFACES, SURFACE_LEAF_ORIGINS.map(candidate => candidate === entry ? withoutException : candidate));
  assert.equal(missing.length, 1);
  assert.match(missing[0] ?? '', /change\.name.*written exception/u);
  for (const egress of ['process-egress', 'os-notification'] as const) {
    const violations = auditSurfaceOrigins(REDACTION_SURFACES.map(candidate => candidate === surface ? { ...candidate, egress } : candidate), SURFACE_LEAF_ORIGINS);
    assert.ok(violations.some(problem => problem.includes('change.name') && problem.includes('may not carry at all')));
  }
}

const PROPOSAL_PLAN_ORIGINS = [
  "wire/assistant-conversation|proposals[].plan.ask|repository-authored",
  "wire/assistant-conversation|proposals[].plan.steps[].label|repository-authored",
  "wire/assistant-conversation|proposals[].plan.steps[].facts[].label|repository-authored",
  "wire/assistant-conversation|proposals[].plan.steps[].facts[].value|external-text",
  "wire/assistant-conversation|proposals[].plan.steps[].facts[].line|external-text",
];

export function checkLoopbackOrigins(): void {
  const ids = ["request/assistant", "request/assistant-turn", "wire/assistant", "request/assistant-history", "wire/assistant-history", "wire/assistant-conversation", "wire/chatgpt-ocr-test"];
  const surfaces = REDACTION_SURFACES.filter(surface => ids.includes(surface.id));
  assert.deepEqual(surfaces.map(surface => surface.id).sort(), ids.sort());
  const origins = SURFACE_LEAF_ORIGINS.filter(entry => ids.includes(entry.surface));
  const expectedOrigins = [
    "request/assistant|message|operator-authored",
    "request/assistant-turn|request.message|operator-authored",
    "request/assistant-turn|message|operator-authored",
    "wire/assistant|result.reply.navigation.libraryId|repository-authored",
    "wire/assistant|result.reply.navigation.query.facets.subject|captured-hr-value",
    "wire/assistant|result.reply.navigation.query.q|repository-authored",
    ...ASSISTANT_PART_LEAF_ORIGINS.flatMap(([path, origin]) => [`wire/assistant|result.reply.parts[].${path}|${origin}`, `wire/assistant-conversation|messages[].payload.parts[].${path}|${origin}`]),
    "wire/assistant-conversation|messages[].payload.parts[]|repository-authored",
    "wire/assistant-conversation|chain.parts[].label|captured-hr-value",
    "wire/assistant-conversation|chain.parts[].meta|repository-authored",
    "wire/assistant-conversation|chain.parts[].runs[].text|repository-authored",
    "wire/assistant-conversation|chain.parts[].steps[].runs[].text|repository-authored",
    ...PROPOSAL_PLAN_ORIGINS,
    "wire/assistant-conversation|sessions[].label|captured-hr-value",
    "wire/assistant-conversation|sessions[].workflow|repository-authored",
    ...["title", "draft", "composer"].flatMap(path => [`request/assistant-history|${path}|operator-authored`, `wire/assistant-conversation|${path}|operator-authored`]),
    "request/assistant-history|text|repository-authored",
    "request/assistant-history|messages[].text|external-text",
    "wire/assistant-history|chats[].title|operator-authored",
    "wire/assistant-history|watchEvents[].title|repository-authored",
    "wire/assistant-conversation|messages[].attachments[].name|local-filesystem-name",
    "wire/assistant-conversation|turnQueue.items[].attachments[].name|local-filesystem-name",
    "wire/assistant-conversation|turnQueue.items[].message|operator-authored",
    "wire/assistant-conversation|messages[].payload.recording.navigation.libraryId|repository-authored",
    "wire/assistant-conversation|messages[].payload.recording.navigation.query.facets.subject|captured-hr-value",
    "wire/assistant-conversation|messages[].payload.recording.navigation.query.q|repository-authored",
    "wire/chatgpt-ocr-test|model|external-text",
    "wire/chatgpt-ocr-test|message|repository-authored",
  ];
  assert.deepEqual(origins.map(entry => `${entry.surface}|${entry.path}|${entry.origin}`).sort(), expectedOrigins.sort());
  assert.equal(SURFACE_LEAF_ORIGINS.find(entry => entry.surface === "wire/bootstrap" && entry.path === "actor.label")?.origin, "operator-authored");
  for (const entry of origins) {
    assert.equal(auditSurfaceOrigins(REDACTION_SURFACES, SURFACE_LEAF_ORIGINS.filter(candidate => candidate !== entry)).length, 1);
    if (entry.origin !== "repository-authored") {
      for (const egress of ["process-egress", "os-notification"] as const) {
        assert.ok(auditSurfaceOrigins(surfaces.map(surface => ({ ...surface, egress })), origins)
          .some(problem => problem.startsWith(`${entry.surface} (${egress}) leaf "${entry.path}"`) && problem.includes("may not carry at all")));
      }
    }
  }
}

export function checkAssistantEgress(): void {
  const egress = REDACTION_SURFACES.filter(surface => surface.egress === "process-egress");
  assert.deepEqual(egress.map(surface => surface.id).sort(), ["egress/assistant-user-message", "egress/assistant-replay", ...assistantToolEgress().surfaces.map(surface => surface.id)].sort());
  assert.ok(egress.length > 8);
  const origins = SURFACE_LEAF_ORIGINS.filter(entry => egress.some(surface => surface.id === entry.surface));
  assertAssistantEgressOrigins(origins);
  for (const origin of ["captured-hr-value", "external-text", "local-filesystem-name", "protected-value"] as const) {
    const leaked = SURFACE_LEAF_ORIGINS.map(entry => entry.surface === "egress/assistant-tool/read_run" && entry.path === "gate.label" ? { ...entry, origin } : entry);
    assert.ok(auditSurfaceOrigins(REDACTION_SURFACES, leaked).some(problem => problem.includes('egress/assistant-tool/read_run (process-egress) leaf "gate.label"') && problem.includes("may not carry at all")), origin);
  }
  const unexcepted = SURFACE_LEAF_ORIGINS.map(entry => entry.surface === "egress/assistant-user-message" ? { surface: entry.surface, path: entry.path, origin: entry.origin } : entry);
  assert.ok(auditSurfaceOrigins(REDACTION_SURFACES, unexcepted).some(problem => problem.includes("needs a written exception")));
  for (const origin of ["captured-hr-value", "external-text", "local-filesystem-name", "protected-value"] as const) {
    const reclassified = SURFACE_LEAF_ORIGINS.map(entry => entry.surface === "egress/assistant-user-message" ? { ...entry, origin } : entry);
    assert.ok(auditSurfaceOrigins(REDACTION_SURFACES, reclassified).some(problem => problem.includes('egress/assistant-user-message (process-egress) leaf "content"') && problem.includes("may not carry at all")), origin);
  }
  const looped = REDACTION_SURFACES.map(surface => surface.id === "egress/assistant-user-message" ? { ...surface, egress: "os-notification" as const } : surface);
  assert.ok(auditSurfaceOrigins(looped, SURFACE_LEAF_ORIGINS).some(problem => problem.includes('egress/assistant-user-message (os-notification) leaf "content"') && problem.includes("may not carry at all")));
  for (const origin of ["operator-authored", "captured-hr-value", "local-filesystem-name", "protected-value"] as const) {
    const reclassified = SURFACE_LEAF_ORIGINS.map(entry => entry.surface === "egress/assistant-replay" && entry.path === "answer" ? { ...entry, origin } : entry);
    assert.ok(auditSurfaceOrigins(REDACTION_SURFACES, reclassified).some(problem => problem.includes('egress/assistant-replay (process-egress) leaf "answer"') && problem.includes("may not carry at all")), origin);
  }
  const replayUnexcepted = SURFACE_LEAF_ORIGINS.map(entry => entry.surface === "egress/assistant-replay" && entry.path === "answer" ? { surface: entry.surface, path: entry.path, origin: entry.origin } : entry);
  assert.ok(auditSurfaceOrigins(REDACTION_SURFACES, replayUnexcepted).some(problem => problem.includes("needs a written exception")));
  const captionExternal = SURFACE_LEAF_ORIGINS.map(entry => entry.surface === "egress/assistant-replay" && entry.path === "caption" ? { ...entry, origin: "external-text" as const } : entry);
  assert.ok(auditSurfaceOrigins(REDACTION_SURFACES, captionExternal).some(problem => problem.includes('egress/assistant-replay (process-egress) leaf "caption"') && problem.includes("may not carry at all")));
  const replayLooped = REDACTION_SURFACES.map(surface => surface.id === "egress/assistant-replay" ? { ...surface, egress: "os-notification" as const } : surface);
  assert.ok(auditSurfaceOrigins(replayLooped, SURFACE_LEAF_ORIGINS).some(problem => problem.includes('egress/assistant-replay (os-notification) leaf "answer"') && problem.includes("may not carry at all")));
  const moved = REDACTION_SURFACES.map(surface => surface.id === "request/assistant" ? { ...surface, egress: "process-egress" as const } : surface);
  assert.ok(auditSurfaceOrigins(moved, SURFACE_LEAF_ORIGINS).some(problem => problem.includes('request/assistant (process-egress) leaf "message"') && problem.includes("may not carry at all")));
}

export function checkHistoryOrigins(): void {
  const reviewed = [
    ["wire/bootstrap", "workflows[].start.inputRun.typedInput.controls[].refusal", "repository-authored"],
    ["wire/bootstrap", "workflows[].start.liveHold", "repository-authored"],
    ["wire/bootstrap", "workflows[].start.launchModes.reason", "repository-authored"],
    ["wire/bootstrap", "workflows[].start.launchModes.stopPoint", "repository-authored"],
    ["wire/bootstrap", "workflows[].start.launchModes.liveInputMode", "repository-authored"],
    ["wire/dashboard-day", "attemptHistory[].endedAt.reason", "repository-authored"],
    ["wire/stream-envelope", "payload.attemptHistory[].endedAt.reason", "repository-authored"],
    ["wire/run-detail-section", "payload.notes[].operatorAction.value", "captured-hr-value"],
    ["wire/run-detail-section", "payload.rows[].displayFields[].label", "repository-authored"],
    ["wire/workflow-explorer", "workflows[].timeline[].operatorFields[].example", "repository-authored"],
    ["wire/workflow-explorer", "workflows[].definitionPreview.groups[].description", "repository-authored"],
  ] as const;
  for (const [surface, path, origin] of reviewed) {
    const entry = SURFACE_LEAF_ORIGINS.find(entry => entry.surface === surface && entry.path === path);
    assert.ok(entry, `${surface}|${path}`);
    assert.equal(entry.origin, origin);
    const remaining = SURFACE_LEAF_ORIGINS.filter(candidate => candidate !== entry);
    const violations = auditSurfaceOrigins(REDACTION_SURFACES, remaining);
    assert.equal(violations.length, 1, `${surface}|${path}`);
    assert.match(violations[0] ?? "", /carries no declared origin/u);
    if (origin === "captured-hr-value") {
      const moved = REDACTION_SURFACES.filter(candidate => candidate.id === surface).map(candidate => ({ ...candidate, egress: "os-notification" as const }));
      assert.ok(auditSurfaceOrigins(moved, SURFACE_LEAF_ORIGINS).some(violation => violation.includes(path) && violation.includes("may not carry at all")));
    }
  }
}
