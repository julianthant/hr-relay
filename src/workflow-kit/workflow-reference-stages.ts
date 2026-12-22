import { z } from "zod";
import { EidSchema, WorkflowIdSchema } from "../rules/identity/ids.js";
import { runTimelineOwnerResolver } from "../rules/runs/run-timeline-owner.js";
import {
  CompareReferenceFields,
  REFERENCE_FIELDS_PREFIX,
  REFERENCE_LOOKUP_NODE,
  ReferenceReviewSchema,
  referenceComparisonForGate,
  referenceReviewId,
} from "../models/processing/workbooks/reference-fields.js";
import { manualReferenceReview, newReferenceFields, REFERENCE_RESULT_FORM, referenceFieldsAt } from "./reference-check.js";
import { PersonLookupInput } from "../models/workflows/person-lookup/input.js";
import { PersonLookupResultSchema } from "../models/workflows/person-lookup/result.js";
import type { WorkflowTimelineGroup, AnyWorkflowEntry, RuntimeEntry, WorkflowTimelineTuple, WorkflowAuthor } from "./workflow-entries.js";
import type { WorkflowDefinition } from "./workflow-definition.js";
import { flattenEntries } from "./workflow-entry-graph.js";
import { defineStepEntries } from "./workflow-entry-author.js";
import type { ChildRunIdentityContext } from "../models/workflow/graph.js";

export const REFERENCE_CHECK_STEP = Object.freeze({ key: "reference-check", label: "Reference spreadsheets" });

interface RunTimelineCategory {
  readonly key?: string;
  readonly label: string;
  readonly system?: string;
  readonly nodes: readonly Readonly<{ id: string; label: string }>[];
  readonly referenceCheck?: Readonly<{ label: string; nodeIds: readonly string[] }>;
}

export function isReferenceStage(id: string): boolean {
  return id === REFERENCE_LOOKUP_NODE || id.startsWith(REFERENCE_FIELDS_PREFIX) || referenceComparisonForGate(id) !== undefined;
}

export function referenceStageSource(id: string): string | undefined {
  const comparison = referenceComparisonForGate(id) ?? id;
  if (comparison === REFERENCE_LOOKUP_NODE || comparison === checkId("start")) return undefined;
  return comparison.slice(REFERENCE_FIELDS_PREFIX.length);
}

export function projectRunTimeline(
  descriptor: readonly RunTimelineCategory[] | Readonly<{ timeline: readonly RunTimelineCategory[]; nodes?: readonly Readonly<{ id: string }>[] | undefined }>,
  recorded: RunTimelineCategory["nodes"] = [],
): readonly RunTimelineCategory[] {
  const timeline = "timeline" in descriptor ? descriptor.timeline : descriptor;
  const reference = timeline.length > 1
    ? timeline.find(category => category.key === REFERENCE_CHECK_STEP.key && category.nodes.every(node => isReferenceStage(node.id)))
    : undefined;
  if (reference === undefined && recorded.length === 0) return timeline;
  const owners = timeline.filter(category => category !== reference);
  const resolveOwner = runTimelineOwnerResolver(owners);
  const retained = new Set(recorded.map(node => node.id));
  const candidates = new Map(reference?.nodes.map(node => [node.id, node]));
  for (const node of recorded) if (!candidates.has(node.id)) candidates.set(node.id, node);
  const nodesByCategory = Map.groupBy(candidates.values(), ({ id }) => {
    if (resolveOwner(id).kind === "owned") return undefined;
    const owner = resolveOwner(id, true);
    if (owner.kind === "owned") return owner.step;
    return owner.kind !== "ambiguous" && retained.has(id) ? "historical" : undefined;
  });
  const positions = new Map(("timeline" in descriptor ? descriptor.nodes : undefined)?.map((node, index) => [node.id, index]));
  const position = (id: string) => positions.get(id) ?? Number.MAX_SAFE_INTEGER;
  const projected = owners.map(owner => {
    const additions = nodesByCategory.get(owner);
    if (additions === undefined) return owner;
    const nodeIds = additions.filter(node => node.id.startsWith(REFERENCE_FIELDS_PREFIX)).map(node => node.id);
    return { ...owner, nodes: [...owner.nodes, ...additions].sort((a, b) => position(a.id) - position(b.id)),
      ...(nodeIds.length === 0 ? {} : { referenceCheck: { label: "Check reference spreadsheets", nodeIds } }) };
  });
  const historical = nodesByCategory.get("historical");
  if (historical === undefined) return projected;
  let key = "historical-steps";
  for (let suffix = 2; owners.some(owner => owner.key === key); suffix++) key = `historical-steps-${suffix}`;
  return [...projected, { key, label: "Historical steps", nodes: historical }];
}

type ReferenceCheck = NonNullable<WorkflowDefinition["referenceCheck"]>;
type Stage = { source: string; check: AnyWorkflowEntry; gate: AnyWorkflowEntry };
type Compatible = (current: string, earlier: string) => boolean;

const lookupId = REFERENCE_LOOKUP_NODE;
const checkId = (suffix: string) => `${REFERENCE_FIELDS_PREFIX}${suffix}`;

function referenceGroup(definition: ReferenceCheck, stageIds: string[], finalCheck: string, finalGate: string): WorkflowTimelineGroup {
  return {
    ...REFERENCE_CHECK_STEP, system: "local" as const,
    description: "Read the selected worksheets when the employee key resolves and compare resolved fields against their reference values.",
    review: {
      pages: [{
        id: "reference-spreadsheets", title: REFERENCE_CHECK_STEP.label, mode: "Read only" as const,
        nodeIds: stageIds.flatMap(suffix => [checkId(suffix), referenceReviewId(suffix)]),
        lines: [
          { id: "read-selection", kind: "read" as const, text: "Read the selected worksheets once when the run resolves the employee key.", nodeIds: stageIds.map(checkId) },
          { id: "compare-fields", kind: "check" as const, text: "Compare each resolved field and review any differences.", nodeIds: stageIds.map(referenceReviewId) },
        ],
        fields: [
          { id: "worksheet", label: "Worksheet", taskFields: [{ nodeId: finalCheck, kind: "output", fieldPath: "mismatches.sheet" }],
            source: { origin: "Selected worksheet", detail: "The worksheet that supplied the comparison value.", chain: [] } },
          { id: "row", label: "Row", taskFields: [{ nodeId: finalCheck, kind: "output", fieldPath: "mismatches.row" }],
            source: { origin: "Selected worksheet", detail: "The retained worksheet row matched to the employee key.", chain: [] } },
          { id: "expected", label: "Reference value", taskFields: [{ nodeId: finalCheck, kind: "output", fieldPath: "mismatches.expected" }],
            source: { origin: "Selected worksheet", detail: "The cell value from the captured version.", chain: [] } },
          { id: "actual", label: "Resolved value", taskFields: [{ nodeId: finalCheck, kind: "output", fieldPath: "mismatches.actual" }],
            source: { origin: "Workflow", detail: "The value the workflow resolved for the same field.", chain: [] } },
        ],
      }],
      branchLabels: [],
      decisions: [
        { id: "reference-result", label: "Reference comparison", reads: { nodeId: finalCheck, fieldPath: "review" },
          nodeIds: stageIds.map(checkId), initial: "null", outcomes: [
            { value: "null", label: "No differences to review", then: "Continues with the next workflow action." },
            { value: "true", label: definition.reviewMissing ? "Reference check needs review" : "Field differs", then: "Waits for your decision in Logs in both live and dry runs." },
          ] },
        { id: "reference-check-review", label: "Review reference spreadsheet differences", reads: { nodeId: finalGate, fieldPath: "decision" },
          nodeIds: stageIds.map(referenceReviewId), initial: "continue", when: [{ "reference-result": ["true"] }],
          outcomes: [{ value: "continue", label: "Continue anyway", then: "Continues after you accept the displayed differences." }],
          cancellation: { label: "Cancel run", then: "Cancels the run at the reference review." } },
      ],
    } as const,
  };
}

function bindReferenceLookup(
  lookupName: NonNullable<ReferenceCheck["lookupName"]>,
  { input, outputs }: { input: unknown; outputs: Readonly<Record<string, unknown>> },
) {
  const check = CompareReferenceFields.output.safeParse(outputs[checkId("start")]);
  const [name] = referenceFieldsAt({ fullName: lookupName }, input);
  return check.success && check.data.captured === null && name !== undefined
    ? [{ name: name.value, crmCheck: false, keepNonHdh: true }] : [];
}

function referenceLookupItemId(_input: z.output<typeof PersonLookupInput>, context: ChildRunIdentityContext) {
  return context.canonicalItemId;
}

function referenceLookup<Input extends z.ZodType>(author: WorkflowAuthor<Input>, lookupName: NonNullable<ReferenceCheck["lookupName"]>, start: AnyWorkflowEntry) {
  return author.delegate({
    id: lookupId, label: "Resolve a reference Employee ID",
    target: { id: WorkflowIdSchema.parse("person-lookup"), input: PersonLookupInput, result: PersonLookupResultSchema },
    edgeId: lookupId, cardinality: "many", await: "terminal", join: "all-settled",
    policy: { onChildFailed: "allow-partial", cascadeCancel: "cascade", afterChildRetry: "manual-parent-resume" },
  }, [start], {
    bind: bindReferenceLookup.bind(undefined, lookupName),
    deriveChildItemId: referenceLookupItemId,
  });
}

function fieldsForSource(definition: ReferenceCheck, id: string, value: unknown) {
  return id === lookupId
    ? referenceFieldsAt({ eid: "0.output.activeStatus.details.eid", fullName: "0.output.activeStatus.details.name" }, value)
    : referenceFieldsAt(definition.outputs[id] ?? {}, value);
}

function comparisonContext(definition: ReferenceCheck, stageIds: string[], compatible: Compatible) {
  const lookupName = definition.lookupName;
  const columns = [...new Set([definition.key, ...Object.keys(definition.input ?? {}), ...Object.values(definition.outputs).flatMap(Object.keys)])];
  const keySchema = definition.key === "eid" ? EidSchema : z.email();
  return { definition, stageIds, compatible, lookupName, columns, keySchema, fieldsFor: fieldsForSource.bind(undefined, definition) };
}

function comparisonInput(
  context: ReturnType<typeof comparisonContext>,
  currentStage: { suffix: string; index: number; previous: Stage[]; resolved: AnyWorkflowEntry[] },
  { input, outputs }: { input: unknown; outputs: Readonly<Record<string, unknown>> },
): z.input<typeof CompareReferenceFields.input> {
  const { definition, stageIds, compatible, lookupName, columns, keySchema, fieldsFor } = context;
  const { suffix, index, previous, resolved } = currentStage;
  const prior = previous.flatMap(stage => {
    const output = outputs[stage.check.id];
    return output === undefined ? [] : [{ source: stage.source, output: CompareReferenceFields.output.parse(output), continued: outputs[stage.gate.id] !== undefined }];
  });
  const sheets = prior.find(stage => stage.output.captured !== null)?.output.captured ?? null;
  const initial = referenceFieldsAt(definition.input ?? {}, input);
  const current = suffix === "start" ? initial : fieldsFor(suffix, outputs[suffix]);
  const fields = sheets !== null ? newReferenceFields(current, [
    ...initial, ...prior.flatMap(stage => fieldsFor(stage.source, outputs[stage.source])),
  ]) : [
    ...initial,
    ...resolved.flatMap(node => fieldsFor(node.id, outputs[node.id])),
  ];
  const key = (lookupName === undefined || suffix === "start" || suffix === lookupId ? fields : [])
    .find(field => field.field === definition.key && keySchema.safeParse(field.value).success)?.value;
  return {
    read: sheets !== null || key === undefined ? null : { typeId: definition.selection.id, key, keyField: definition.key, columns },
    keyField: definition.key, sheets, fields,
    ...(definition.reviewMissing === undefined ? {} : { reviewMissing: definition.reviewMissing }),
    approved: prior.filter(stage => stage.continued).flatMap(stage => stage.output.mismatches.map(({ source, field }) => ({ source, field }))),
    last: !stageIds.slice(index + 1).some(later => compatible(later, suffix)),
  };
}

function compatibleBranches(branches: (readonly (readonly string[])[])[], current: string, earlier: string): boolean {
  return branches.every(cases => {
    const targets = cases.find(members => members.includes(current));
    return targets === undefined || targets.includes(earlier) || !cases.some(members => members.includes(earlier));
  });
}

export function referenceStages<Input extends z.ZodType>(
  definition: ReferenceCheck, steps: readonly WorkflowTimelineTuple[], author: WorkflowAuthor<Input>,
) {
  const order = flattenEntries(steps) as readonly RuntimeEntry[];
  const mapped = order.filter(node => Object.hasOwn(definition.outputs, node.id));
  const branches = order.flatMap(entry => entry.kind === "branch" ? [Object.values(entry.cases)] : []);
  const compatible = compatibleBranches.bind(undefined, branches);
  const lookupName = definition.lookupName;
  const stageIds = ["start", ...(lookupName === undefined ? [] : [lookupId]), ...mapped.map(node => node.id)];
  const finalStage = stageIds.at(-1) ?? "start";
  const finalCheck = checkId(finalStage), finalGate = referenceReviewId(finalStage);
  const group = referenceGroup(definition, stageIds, finalCheck, finalGate);
  const entries = defineStepEntries(group);
  const earlier: Stage[] = [];
  const producers: AnyWorkflowEntry[] = [];
  const referenceEntries: AnyWorkflowEntry[] = [];
  const context = comparisonContext(definition, stageIds, compatible);
  for (const [index, suffix] of stageIds.entries()) {
    if (lookupName !== undefined && suffix === lookupId) {
      const lookup = referenceLookup(author, lookupName, earlier[0].check);
      referenceEntries.push(lookup);
      producers.push(lookup);
    } else {
      const source = mapped.find(node => node.id === suffix);
      if (source !== undefined) producers.push(source);
    }
    const previous = earlier.filter(stage => compatible(suffix, stage.source));
    const resolved = producers.filter(node => compatible(suffix, node.id));
    const bind = comparisonInput.bind(undefined, context, { suffix, index, previous, resolved });
    const check = author.task(entries.task(checkId(suffix), CompareReferenceFields, {
      replay: "checkpoint", when: { kind: "is-present", of: { from: "reference", typeId: definition.selection.id } },
    }), [...resolved, ...previous.flatMap(stage => [stage.check, stage.gate])], bind);
    const gate = author.gate(entries.operatorGate(referenceReviewId(suffix), {
      label: "Review reference spreadsheet differences", result: ReferenceReviewSchema,
      when: { kind: "is-present", of: { from: "node", nodeId: check.id, path: "review" } },
    }), [check]);
    earlier.push({ source: suffix, check, gate });
    referenceEntries.push(check, gate);
  }
  const manual = definition.manual;
  const retainsReview = manual === "review-on-own-start";
  const retained = [finalCheck, finalGate];
  return [manual === undefined ? group : author.group(group, { manual: {
    off: "values", form: REFERENCE_RESULT_FORM,
    ...(retainsReview ? { ownStartOnly: true, keeps: [finalGate] } : {}),
    produces: retainsReview ? { [finalCheck]: manualReferenceReview } : {},
    skips: referenceEntries.map(entry => entry.id).filter(id => !retainsReview || !retained.includes(id)),
    skipsGatesAndTransactions: true,
  } }), referenceEntries] as const;
}
