import { z } from "zod";
import { ReadWorkbookReference } from "../../models/processing/workbooks/read-reference.js";
import { WORKSHEET_ROW_CHOICE_GATE, WorksheetRowChoiceSchema } from "../../models/processing/workbooks/reference-choice.js";
import type { AnyTaskContract } from "../../models/task/task-contract.js";
import { findGateDecision, type GateDecisionDeclaration } from "../../models/trust/gate-decisions.js";
import type { RuntimeFlowNode } from "../../models/workflow/graph.js";
import type { NodeConditionSpec } from "../../models/workflow/node-condition.js";
import { CrmDocumentPeopleSchema } from "../../models/workflows/crm-doc-download/input.js";
import { CRM_DOCUMENT_ROSTER_FIELDS } from "../../models/workflows/crm-doc-download/documents.js";
import { CRM_DOCUMENT_ROW_CHOICE_GATE_ID, CrmDocumentRowChoiceSchema, ReadCrmDocumentRows } from "../../models/workflows/crm-doc-download/read-document-rows.js";
import { ReadI9CheckReferenceConflicts } from "../../models/workflows/i9-check-start/read-reference-conflicts.js";
import { I9_CHECK_REFERENCE } from "../../models/workflows/i9-check/start.js";
import { OcrCanonicalInputSchema } from "../../models/workflows/ocr/input.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../models/workflows/ocr/roster.js";
import { ONBOARDING_ROSTER_TYPE_ID } from "../../models/workflows/onboarding/roster.js";
import { DateOnlySchema } from "../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../workflow.js";

type RowSelectionRequirement = Readonly<{
  input: Readonly<Record<string, z.ZodType>>;
  reference: Readonly<{ id: string; mode: "all" | "keys"; keyFieldId: string; fields: readonly string[] }>;
  tasks: Readonly<Record<string, AnyTaskContract>>;
  result: z.ZodType;
  when: NodeConditionSpec;
}>;

const { roster, rosterChoice } = OcrCanonicalInputSchema.shape;
const requirements: Readonly<Record<NonNullable<GateDecisionDeclaration["rowSelection"]>, RowSelectionRequirement>> = {
  roster: {
    input: { roster, rosterChoice }, reference: { id: OCR_ROSTER_TYPE_ID, mode: "all", keyFieldId: "eid", fields: OCR_ROSTER_FIELDS }, tasks: {}, result: WorksheetRowChoiceSchema,
    when: { kind: "equals", of: { from: "input", path: "rosterChoice" }, value: "required" },
  },
  "i9-retention": {
    input: { asOf: DateOnlySchema }, reference: { id: I9_CHECK_REFERENCE.typeId, mode: "keys", keyFieldId: "eid", fields: I9_CHECK_REFERENCE.fields },
    tasks: { "read-reference": ReadWorkbookReference, "read-reference-conflicts": ReadI9CheckReferenceConflicts }, result: WorksheetRowChoiceSchema,
    when: { kind: "is-true", of: { from: "node", nodeId: "read-reference-conflicts", path: "needsChoice" } },
  },
  "crm-documents": {
    input: { people: CrmDocumentPeopleSchema }, reference: { id: ONBOARDING_ROSTER_TYPE_ID, mode: "keys", keyFieldId: "email", fields: CRM_DOCUMENT_ROSTER_FIELDS },
    tasks: { "document-rows": ReadCrmDocumentRows }, result: CrmDocumentRowChoiceSchema,
    when: { kind: "equals", of: { from: "node", nodeId: "document-rows", path: "state" }, value: "resolve-required" },
  },
};
const rowGates: ReadonlySet<string> = new Set([WORKSHEET_ROW_CHOICE_GATE, CRM_DOCUMENT_ROW_CHOICE_GATE_ID]);

function inputIssue(canonicalInput: z.ZodType, input: RowSelectionRequirement["input"]): string | undefined {
  for (const [field, schema] of Object.entries(input)) {
    if (!(canonicalInput instanceof z.ZodObject) || !Object.hasOwn(canonicalInput.shape, field)) return `its input is missing the "${field}" field`;
    const declared: unknown = Reflect.get(canonicalInput.shape, field);
    if (declared !== schema) return `its input field "${field}" must reuse the schema the row picker reads`;
  }
  return undefined;
}

function fieldIssue(declared: readonly string[], keyFieldId: string, reference: RowSelectionRequirement["reference"]): string | undefined {
  const missing = reference.fields.find(field => !declared.includes(field));
  if (missing !== undefined) return `its workbook fields are missing "${missing}"`;
  const extra = declared.find(field => !reference.fields.includes(field));
  if (extra !== undefined) return `its workbook fields include "${extra}", which the row picker does not read`;
  if (declared.some((field, index) => field !== reference.fields[index])) return `its workbook fields must be in the order ${reference.fields.join(", ")}`;
  return keyFieldId === reference.keyFieldId ? undefined : `its workbook key field must be "${reference.keyFieldId}", not "${keyFieldId}"`;
}

function referenceIssue({ workbookReference }: AnyWorkflowDescriptor, { id, mode }: RowSelectionRequirement["reference"]): string | undefined {
  return workbookReference?.id === id && workbookReference.mode === mode ? undefined
    : `it must declare the "${id}" workbook reference in "${mode}" mode`;
}

function sourceIssue(descriptor: AnyWorkflowDescriptor, { reference, tasks }: RowSelectionRequirement): string | undefined {
  const source = referenceIssue(descriptor, reference);
  if (source !== undefined || descriptor.workbookReference === undefined) return source;
  const fields = fieldIssue(descriptor.requiredWorkbookFields, descriptor.workbookReference.keyFieldId, reference);
  if (fields !== undefined) return fields;
  const nodes = descriptorRuntimeNodes(descriptor);
  const missing = Object.entries(tasks).find(([id, contract]) =>
    !nodes.some(node => node.kind === "task" && String(node.id) === id && String(node.uses.id) === String(contract.id)));
  return missing === undefined ? undefined : `it is missing the "${missing[0]}" task`;
}

function gateIssue(gate: Extract<RuntimeFlowNode, { kind: "gate" }>, { result, when }: RowSelectionRequirement): string | undefined {
  if (gate.resolvedBy !== "operator" || gate.result !== result) return "its gate must record the operator's row choice";
  return gate.when !== undefined && canonicalJsonStringify(gate.when) === canonicalJsonStringify(when) ? undefined
    : `its gate must wait only when "${when.of.from === "reference" ? when.of.typeId : when.of.path}" needs a choice`;
}

export function readsRosterSelection(canonicalInput: z.ZodType): boolean {
  return inputIssue(canonicalInput, requirements.roster.input) === undefined;
}

function assertCapturedRosterGate(descriptor: AnyWorkflowDescriptor): void {
  if (!readsRosterSelection(descriptor.canonicalInput)) return;
  const issue = referenceIssue(descriptor, requirements.roster.reference);
  if (issue !== undefined) throw new Error(`workflow ${descriptor.id} captures an employee roster: ${issue}`);
  if (!descriptorRuntimeNodes(descriptor).some(node => node.kind === "gate" && node.id === WORKSHEET_ROW_CHOICE_GATE)) {
    throw new Error(`workflow ${descriptor.id} captures an employee roster but has no "${WORKSHEET_ROW_CHOICE_GATE}" gate for conflicting rows`);
  }
}

export function assertRowSelection(descriptor: AnyWorkflowDescriptor): void {
  assertCapturedRosterGate(descriptor);
  for (const node of descriptorRuntimeNodes(descriptor)) {
    if (node.kind !== "gate" || !rowGates.has(node.id)) continue;
    const declaration = findGateDecision(descriptor.id, node.id);
    if (declaration?.rowSelection === undefined) throw new Error(`workflow ${descriptor.id} has gate "${node.id}" but registers no row selection for it`);
    const requirement = requirements[declaration.rowSelection];
    const issue = inputIssue(descriptor.canonicalInput, requirement.input) ?? sourceIssue(descriptor, requirement) ?? gateIssue(node, requirement)
      ?? (descriptor.version < (declaration.rowSelectionFromVersion ?? 1) ? `its row choices start at version ${String(declaration.rowSelectionFromVersion)}` : undefined);
    if (issue !== undefined) throw new Error(`workflow ${descriptor.id} cannot use the "${declaration.rowSelection}" row selection: ${issue}`);
  }
}
