import { confirmBinding } from "../../../models/intake/mapping.js";
import { type IntakeLayout, IntakeParseSchema, resolveInspectSelection } from "../../../models/intake/parse.js";
import type { IntakeProjection } from "../../../models/intake/projection.js";
import { resolveIntakeComparison } from "../../../models/intake/review.js";
import { validateIntakeRows } from "../../../models/intake/validate.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { deriveItemId } from "../../../rules/identity/identifiers.js";
import { ItemIdSchema } from "../../../rules/identity/ids.js";
import { workflowPlanning } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { TargetReference } from "../lifecycle/run-fan-out.js";
import { dryRunRefusalMessage, supportsDryRun } from "../start/plan.js";
import { applied, type CommandApplication } from "./command-application.js";
import type { CommandKernelDependencies } from "./command-kernel.js";
import { conflict, reject } from "./command-refusal.js";
import { resolveDescriptorOrReject } from "./run-command-context.js";
import { enqueueManifest } from "./intake-enqueue.js";

type IntakeCommand = Extract<CommandRequest, { family: "intake" }>;

export interface IntakeProjectionResolver {
  resolve(workflowId: string): IntakeProjection | undefined;
}

function intakeTarget(intakeSessionId: string): TargetReference {
  return { family: "intake", intakeSessionId };
}

export function executeIntake(
  dependencies: CommandKernelDependencies,
  repositories: AuthorityRepositories,
  request: IntakeCommand,
  now: string,
): CommandApplication {
  const sessionId = request.target.intakeSessionId;
  const current = repositories.intakeSessions.get(sessionId);
  if (current === undefined) reject(request, "target-not-found", `intake session ${sessionId} does not exist`);
  if (request.type !== "enqueue-intake-manifest"
    && current.state !== "mapping" && current.state !== "validated") {
    reject(
      request,
      "invalid-state",
      `intake session ${sessionId} is ${current.state}; only an open session accepts mapping commands`,
    );
  }

  const target = intakeTarget(sessionId);
  const noOp = (): CommandApplication => applied(request, [target], [{ target, before: current.version, after: current.version }]);
  const applyUpdate = (next: unknown): CommandApplication => {
    const updated = repositories.intakeSessions.update(next);
    return applied(request, [target], [{ target, before: current.version, after: updated.version }]);
  };

  const context = { current, dependencies, repositories, sessionId, now, noOp, applyUpdate };
  switch (request.type) {
    case "inspect-intake": return inspect(context, request);
    case "confirm-intake-mapping": return confirmMapping(context, request);
    case "correct-intake-row": return correctRow(context, request);
    case "exclude-intake-row": return excludeRow(context, request);
    case "validate-intake": return validate(context, request);
    case "enqueue-intake-manifest": return enqueueManifest({ current, dependencies, repositories, sessionId, now, target, request },
      () => {
        const projection = requireProjection(context, request);
        const descriptor = resolveDescriptorOrReject(dependencies, request, current.workflow);
        if (request.payload.dryRun && !supportsDryRun(descriptor)) reject(request, "policy-refused", dryRunRefusalMessage(descriptor));
        return { projection, descriptor, layout: currentLayout(context, request) };
      });
  }
}

type IntakeContext = {
  current: NonNullable<ReturnType<AuthorityRepositories["intakeSessions"]["get"]>>;
  dependencies: CommandKernelDependencies;
  repositories: AuthorityRepositories;
  sessionId: string;
  now: string;
  noOp: () => CommandApplication;
  applyUpdate: (next: unknown) => CommandApplication;
};

function requireProjection({ current, dependencies }: IntakeContext, request: IntakeCommand): IntakeProjection {
  const projection = dependencies.intakeProjections.resolve(current.workflow);
  if (projection === undefined) {
    reject(
      request,
      "policy-refused",
      `workflow ${current.workflow} declares no intake projection; it is not spreadsheet-capable, `
      + "so no column can be bound to it",
    );
  }
  return projection;
}

function parseAt({ current, dependencies, sessionId }: IntakeContext, request: IntakeCommand, sheet: string, headerRowIndex: number | null) {
  const parse = IntakeParseSchema.parse(dependencies.intakeParser.parse({
    artifact: current.artifact,
    sheet,
    headerRowIndex,
  }));
  if (parse.state === "refused") {
    reject(
      request,
      "invalid-state",
      `intake session ${sessionId} cannot read its source (${parse.code}): ${parse.message}`,
    );
  }
  return parse;
}

function currentLayout(context: IntakeContext, request: IntakeCommand): IntakeLayout {
  const { current, sessionId } = context;
  const headerRowIndex = current.headerRowIndex;
  if (headerRowIndex === null) {
    reject(
      request,
      "invalid-state",
      `intake session ${sessionId} has no settled header row on sheet ${JSON.stringify(current.sheet)}; `
      + "choose one with inspect-intake before mapping",
    );
  }
  const parse = parseAt(context, request, current.sheet, headerRowIndex);
  if (parse.layout === null) {
    throw new Error(
      `intake session ${sessionId} names header row ${String(headerRowIndex)} on sheet `
      + `${JSON.stringify(current.sheet)}, but the parser settled no layout for it`,
    );
  }
  return parse.layout;
}

function boundedSourceRow({ current }: IntakeContext, request: IntakeCommand, layout: IntakeLayout, sourceRow: number) {
  if (sourceRow > layout.rows.length) {
    reject(
      request,
      "invalid-state",
      `source row ${String(sourceRow)} is beyond the ${String(layout.rows.length)} data rows sheet `
      + `${JSON.stringify(current.sheet)} holds under header row ${String(layout.headerRowIndex)}`,
    );
  }
}

function inspect(context: IntakeContext, request: Extract<IntakeCommand, { type: "inspect-intake" }>) {
  const { current, now, repositories, noOp, applyUpdate } = context;
  const comparisonManifestId = request.payload.comparisonManifestId ?? current.comparisonManifestId;
  if (request.payload.comparisonManifestId !== undefined) {
    if (current.version !== request.target.expectedVersion) conflict(request, current.version, "the comparison was selected from a stale Intake review");
    try { resolveIntakeComparison({ ...current, comparisonManifestId }, repositories.intakeManifests); }
    catch (error) { reject(request, "invalid-state", error instanceof Error ? error.message : String(error)); }
  }
  const selection = resolveInspectSelection(current, request.payload);
  const parse = parseAt(context, request, selection.sheet, selection.headerRowIndex);
  const settled = parse.layout === null ? null : parse.layout.headerRowIndex;
  if (selection.sheet === current.sheet && settled === current.headerRowIndex) {
    if (comparisonManifestId === current.comparisonManifestId) return noOp();
    return applyUpdate({ ...current, comparisonManifestId, updatedAt: now, version: current.version + 1 });
  }
  return applyUpdate({
    ...current,
    sheet: selection.sheet,
    ...(comparisonManifestId === undefined ? {} : { comparisonManifestId }),
    headerRowIndex: settled,
    bindings: [],
    corrections: [],
    exclusions: [],
    state: "mapping",
    validation: { state: "none" },
    updatedAt: now,
    version: current.version + 1,
  });
}

function confirmMapping(context: IntakeContext, request: Extract<IntakeCommand, { type: "confirm-intake-mapping" }>) {
  const { current, now, noOp, applyUpdate } = context;
  const projection = requireProjection(context, request);
  const layout = currentLayout(context, request);
  if (layout.headerFingerprint !== request.payload.headerFingerprint) {
    reject(
      request,
      "schema-mismatch",
      `this file's layout is ${layout.headerFingerprint.slice(0, 12)}…, not the `
      + `${request.payload.headerFingerprint.slice(0, 12)}… the confirmation was built against; `
      + "reload the mapping grid before confirming a binding",
    );
  }
  if (projection.target(request.payload.targetFieldId) === undefined) {
    reject(
      request,
      "invalid-state",
      `${current.workflow} does not declare intake target ${request.payload.targetFieldId}`,
    );
  }
  const column = layout.columns.find((entry) => entry.sourceColumnId === request.payload.sourceColumnId);
  if (column === undefined) {
    reject(
      request,
      "invalid-state",
      `no column with id ${request.payload.sourceColumnId} is present in this file under header row `
      + `${String(layout.headerRowIndex)}`,
    );
  }
  const held = current.bindings.find((entry) => entry.targetFieldId === request.payload.targetFieldId);
  if (held !== undefined && held.sourceColumnId === request.payload.sourceColumnId) return noOp();
  const binding = confirmBinding({
    projection,
    detected: layout.columns,
    targetFieldId: request.payload.targetFieldId,
    sourceColumnId: request.payload.sourceColumnId,
    confirmedAt: now,
  });
  return applyUpdate({
    ...current,
    bindings: [
      ...current.bindings.filter((entry) => entry.targetFieldId !== binding.targetFieldId),
      binding,
    ].sort((left, right) => left.targetFieldId.localeCompare(right.targetFieldId)),
    state: "mapping",
    validation: { state: "none" },
    updatedAt: now,
    version: current.version + 1,
  });
}

function correctRow(context: IntakeContext, request: Extract<IntakeCommand, { type: "correct-intake-row" }>) {
  const { current, now, noOp, applyUpdate } = context;
  const projection = requireProjection(context, request);
  const layout = currentLayout(context, request);
  boundedSourceRow(context, request, layout, request.payload.sourceRow);
  const target = projection.target(request.payload.field);
  if (target === undefined) {
    reject(
      request,
      "invalid-state",
      `${current.workflow} does not declare intake target ${request.payload.field}`,
    );
  }
  const binding = current.bindings.find((entry) => entry.targetFieldId === target.targetFieldId);
  if (binding === undefined) {
    reject(
      request,
      "invalid-state",
      `${request.payload.field} has no bound column, so there is no cell to correct; `
      + "bind a column first",
    );
  }
  if (binding.canonicalFieldId !== target.canonicalFieldId
    || layout.columns.filter((column) => column.sourceColumnId === binding.sourceColumnId).length !== 1) {
    reject(request, "invalid-state", `the binding for ${request.payload.field} must match exactly one source column and the declared canonical field`);
  }
  const held = current.corrections.find((entry) =>
    entry.sourceRow === request.payload.sourceRow && entry.field === request.payload.field);
  if (held !== undefined && held.correctedValue === request.payload.correctedValue) return noOp();
  return applyUpdate({
    ...current,
    corrections: [
      ...current.corrections.filter((entry) =>
        entry.sourceRow !== request.payload.sourceRow || entry.field !== request.payload.field),
      {
        sourceRow: request.payload.sourceRow,
        field: request.payload.field,
        correctedValue: request.payload.correctedValue,
        correctedAt: now,
      },
    ],
    state: "mapping",
    validation: { state: "none" },
    updatedAt: now,
    version: current.version + 1,
  });
}

function excludeRow(context: IntakeContext, request: Extract<IntakeCommand, { type: "exclude-intake-row" }>) {
  const { current, now, noOp, applyUpdate } = context;
  const layout = currentLayout(context, request);
  boundedSourceRow(context, request, layout, request.payload.sourceRow);
  const held = current.exclusions.find((entry) => entry.sourceRow === request.payload.sourceRow);
  if (held !== undefined) {
    if (held.reason === request.payload.reason) return noOp();
    reject(
      request,
      "invalid-state",
      `source row ${String(request.payload.sourceRow)} is already excluded (${held.reason}); `
      + "an exclusion records the reason it was made with",
    );
  }
  return applyUpdate({
    ...current,
    exclusions: [
      ...current.exclusions,
      { sourceRow: request.payload.sourceRow, reason: request.payload.reason, excludedAt: now },
    ].sort((left, right) => left.sourceRow - right.sourceRow),
    state: "mapping",
    validation: { state: "none" },
    updatedAt: now,
    version: current.version + 1,
  });
}

function validate(context: IntakeContext, request: Extract<IntakeCommand, { type: "validate-intake" }>) {
  const { current, now, dependencies, applyUpdate } = context;
  const projection = requireProjection(context, request);
  const descriptor = resolveDescriptorOrReject(dependencies, request, current.workflow);
  const layout = currentLayout(context, request);
  const planning = workflowPlanning(descriptor);
  validateIntakeRows({
    workflow: current.workflow,
    sourceSha256: current.artifact.sha256,
    projection,
    detected: layout.columns,
    bindings: current.bindings,
    rows: layout.rows,
    constants: current.constants,
    corrections: current.corrections,
    excludedRows: current.exclusions.map((entry) => entry.sourceRow),
    readAt: now,
    deriveItemId: (parsedInput) =>
      ItemIdSchema.parse(deriveItemId(current.workflow, planning.matchKey(parsedInput))),
  });
  return applyUpdate({
    ...current,
    state: "validated",
    validation: { state: "validated", validatedAt: now, readAt: now },
    updatedAt: now,
    version: current.version + 1,
  });
}
