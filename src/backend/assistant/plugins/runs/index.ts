import { PayPathFilingResult, PayPathFilingTarget } from "../../paypath-filing-evidence.js";
import { AssistantSmartHrLookupResult } from "../../ucpath-check-evidence.js";
import { runTimelineOwnerResolver } from "../../../../rules/runs/run-timeline-owner.js";
import { z } from "zod";
import { CrossDateSearchStateFacetSchema, type CrossDateSearchResult } from "../../../../models/dashboard/search.js";
import { QueueStatusSchema } from "../../../../models/dashboard/projection.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import { OnbaseLookupResult } from "../../../../models/systems/onbase/read-documents.js";
import { UcpathCheckResult } from "../../../../models/workflows/ucpath-check/input.js";
import { ErrorCodeSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { JsonValueSchema } from "../../../../rules/validation/canonical-json.js";
import { AssistantToolRefusal, referenceSchema, type AssistantPlugin, type AssistantToolContext } from "../plugin.js";
import type { RunDetailWire } from "../../../../models/dashboard/run-detail.js";
import type { AssistantPluginDeps } from "../registry.js";
import { RunStepStateSchema } from "../../../../models/dashboard/primitives.js";
import { OperatorGateResolutionSchema } from "../../../../models/workflow/gates.js";
import { RunReceiptResultSchema } from "../../../../models/trust/receipt-vocabulary.js";
import { TerminalNotRunReasonSchema } from "../../../../models/run/lifecycle-vocabulary.js";

const RunRow = z.strictObject({
  run: referenceSchema("R"), person: referenceSchema("P").nullable(), workflow: WorkflowIdSchema, status: CrossDateSearchStateFacetSchema,
  day: z.iso.date(), version: z.number().int().positive(), dryRun: z.boolean(), failureCode: ErrorCodeSchema.nullable(),
});

export function runReferences(result: CrossDateSearchResult, context: AssistantToolContext, workflowLabel: (id: string) => string) {
  const subject = result.metadata.subject;
  return {
    run: context.references.issue("R", result.runId, `${workflowLabel(result.workflowId)} run, ${result.partitionDay}`, { expand: result.runId }),
    person: subject.state === "available" ? context.references.issue("P", subject.value, subject.value) : null,
  };
}
function runRow(result: CrossDateSearchResult, context: AssistantToolContext, workflowLabel: (id: string) => string): z.infer<typeof RunRow> {
  return RunRow.parse({ ...runReferences(result, context, workflowLabel), workflow: result.workflowId, status: result.state, day: result.partitionDay,
    version: result.metadata.version, dryRun: result.dryRun, failureCode: result.metadata.failureCode });
}

const findParameters = z.strictObject({ workflow: WorkflowIdSchema.nullable(), status: CrossDateSearchStateFacetSchema.nullable(), day: z.iso.date().nullable(),
  limit: z.number().int().min(1).max(20) });
const runParameters = z.strictObject({
  run: referenceSchema("R"),
  payPath: PayPathFilingTarget.omit({ emplId: true }).extend({
    person: z.union([referenceSchema("P"), referenceSchema("E")]),
    positionNumber: z.union([PayPathFilingTarget.shape.positionNumber, referenceSchema("E")]),
    transactionNumber: z.union([PayPathFilingTarget.shape.transactionNumber.unwrap(), referenceSchema("X")]).nullable(),
  }).nullable(),
});
const logsParameters = z.strictObject({ run: referenceSchema("R"), last: z.number().int().min(1).max(40) });
const ReadRun = z.strictObject({
  run: referenceSchema("R"), person: referenceSchema("P").nullable(), workflow: WorkflowIdSchema, status: QueueStatusSchema,
  attempt: z.number().int().positive(), version: z.number().int().positive(),
  gate: z.strictObject({ state: z.enum(["absent", "open", "resolved"]), label: z.string().nullable(), resolution: OperatorGateResolutionSchema.nullable(), reason: z.string().nullable() }),
  outcome: z.strictObject({ state: z.enum(["absent", "terminal"]), result: RunReceiptResultSchema.nullable(),
    dryRunPreview: z.boolean(), completedAt: z.iso.datetime().nullable(), reason: z.string().nullable() }),
  failure: z.strictObject({ code: ErrorCodeSchema, text: z.string().nullable() }).nullable(),
  ucpathCheck: UcpathCheckResult.nullable(),
  smartHrLookup: AssistantSmartHrLookupResult.nullable().optional(),
  payPathFiling: PayPathFilingResult.optional(),
  onbaseLookup: OnbaseLookupResult.optional(),
});
const Logs = z.strictObject({ total: z.number().int().nonnegative(), steps: z.array(z.strictObject({
  at: z.iso.datetime(), label: z.string(), stepLabel: z.string(), state: RunStepStateSchema,
  skipped: TerminalNotRunReasonSchema.nullable() })) });
function runStatus({ gate, outcome }: RunDetailWire, privateSubject: boolean) {
  return {
    gate: { state: gate.state, label: gate.state === "absent" ? null : gate.label,
      resolution: gate.state === "resolved" ? gate.resolution : null, reason: !privateSubject && gate.state === "absent" ? gate.reason : null },
    outcome: { state: outcome.state, result: outcome.state === "terminal" ? outcome.result : null,
      dryRunPreview: outcome.state === "terminal" && outcome.rehearsal === true,
      completedAt: outcome.state === "terminal" ? outcome.completedAt : null, reason: !privateSubject && outcome.state === "absent" ? outcome.reason : null },
  };
}

const OnbaseReadResult = OnbaseLookupResult.nullable();
function lookupProof(deps: AssistantPluginDeps, id: string, revision: number) {
  const proof = OnbaseReadResult.safeParse(deps.onbaseLookupResult?.(id, revision));
  if (!proof.success) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
  return proof.data === null ? {} : { onbaseLookup: proof.data };
}

const readRunPrivacy = [
  ...["gate.label", "gate.reason", "outcome.reason", "failure.text"].map(path => ({ path, origin: "repository-authored" as const })),
  ...["name", "relationship", "phone.number", "otherPhones[].type", "otherPhones[].number", "otherPhones[].extension",
    "address.fields.address1", "address.fields.address2", "address.fields.city",
    "address.fields.state", "address.fields.postalCode", "address.fields.country"].map(path => ({
    path: `ucpathCheck.contacts[].${path}`, origin: "captured-hr-value" as const,
  }))];

function smartHrLookupOf(deps: AssistantPluginDeps, id: string, detail: ReturnType<AssistantPluginDeps["runDetail"]>) {
  if (detail.header.workflowId !== "ucpath-transaction-lookup") return {};
  const result = deps.smartHrLookupResult?.(id, detail.rowRevision);
  if (result === undefined) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
  return { smartHrLookup: result };
}

function payPathFilingOf(deps: AssistantPluginDeps, input: z.output<typeof runParameters>, version: number, context: AssistantToolContext) {
  if (input.payPath === null) return {};
  const run = context.references.resolve(input.run, ["R"]);
  const { person, positionNumber, transactionNumber } = input.payPath;
  const target = PayPathFilingTarget.safeParse({
    emplId: context.references.resolve(person, ["P", "E"]).expand,
    positionNumber: context.references.expandArgument(positionNumber, ["E"]),
    ...(transactionNumber === null ? {} : { transactionNumber: context.references.expandArgument(transactionNumber, ["X"]) }),
  });
  if (!target.success || deps.payPathFiling === undefined) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
  return { payPathFiling: deps.payPathFiling(run.target, version, target.data) };
}

const readRunDescription = "Read run status, attempt, gate, outcome and failure. Check in UCPath also returns job, transaction or emergency contact results. Search Smart HR " +
  "Transactions returns status and dates with masked transaction numbers, the rows scanned, the applied filter names and the rows each filter excluded, " +
  "observed at the recorded time. Those per-filter counts can overlap and are not added. It does not return action text or an exact transaction number. A " +
  "filtered no-match applies only to those filters. An unsupported status with an exact T-number names Check in UCPath for that one transaction. " +
  "OnBase Document Lookup returns the comparison mode, document or exact-page state, match count or unavailable reason when settled. " +
  "Presence mode searched by employee and document type, whatever the document name. Set " +
  "payPath to null for a standard run read. For an exact Work-Study run, payPath checks a PayPath filing retained by Relay for the exact employee and " +
  "position. not-established means Relay holds a committed write for the requested employee and position that this read cannot confirm: the run did not " +
  "finish done, or a finished run has an operator-confirmed or conflicting commit. Use the supplied person, EID, position and transaction references " +
  "verbatim. Set transactionNumber to null when omitted. A supplied T-number is reported as unverified. A P-number is refused. This local read cannot " +
  "establish approval or absence outside Relay, and grants no Save or Submit authority.";

function detailTools(deps: AssistantPluginDeps, workflowLabel: (id: string) => string): AssistantPlugin["tools"] {
  const currentDetail = (token: string, context: AssistantToolContext) => {
    const entry = context.references.resolve(token, ["R"]), detail = deps.runDetail(entry.target);
    if (entry.version !== undefined && detail.rowRevision !== entry.version) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
    return { id: entry.target, detail };
  };
  const indexed = (id: string) => deps.search({ q: id, scope: "run", facets: {}, limit: 1 }).results.find(result => result.runId === id);
  return [
    { kind: "read", tier: "read", name: "read_run",
      description: readRunDescription,
      parameters: runParameters, output: ReadRun,
      privacy: readRunPrivacy,
      async invoke(value, context) {
        const input = runParameters.parse(value), { id, detail } = currentDetail(input.run, context), result = indexed(id);
        const ucpathCheck = detail.header.workflowId === "ucpath-check" ? deps.ucpathCheckResult(id, detail.rowRevision) : null;
        const smartHrLookup = smartHrLookupOf(deps, id, detail);
        const payPathFiling = payPathFilingOf(deps, input, detail.rowRevision, context);
        const isOnbaseLookup = detail.header.workflowId === "onbase-lookup";
        const proof = isOnbaseLookup ? lookupProof(deps, id, detail.rowRevision) : {};
        context.assertCurrent();
        const failureCode = result?.metadata.failureCode ?? null;
        return JsonValueSchema.parse(ReadRun.parse({
          run: input.run, person: isOnbaseLookup || result === undefined ? null : runReferences(result, context, workflowLabel).person,
          workflow: detail.header.workflowId, status: detail.header.status, attempt: detail.header.attempt, version: detail.rowRevision,
          ...runStatus(detail, isOnbaseLookup),
          failure: failureCode === null ? null : { code: failureCode, text: operatorFailureSentence(failureCode) },
          ucpathCheck, ...smartHrLookup, ...payPathFiling, ...proof,
        }));
      } },
    { kind: "read", tier: "read", name: "read_run_logs",
      description: "Read the last events of one run's Logs timeline in order. Name each step by stepLabel, the label shown in Logs; label names the action inside that step. Includes state and why a skipped action did not run.",
      parameters: logsParameters, output: Logs, privacy: [{ path: "steps[].label", origin: "repository-authored" }, { path: "steps[].stepLabel", origin: "repository-authored" }],
      async invoke(value, context) {
        const input = logsParameters.parse(value), { timeline } = currentDetail(input.run, context).detail;
        const { events } = timeline;
        context.assertCurrent();
        const resolveOwner = runTimelineOwnerResolver(timeline.steps);
        return JsonValueSchema.parse({ total: events.length, steps: events.slice(-input.last).map(event => {
          const owner = resolveOwner(event.native?.nodeId);
          if (owner.kind !== "owned") throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
          return { at: event.at, label: event.label, stepLabel: owner.step.label, state: event.state,
            skipped: event.notRun.state === "present" ? event.notRun.reason : null };
        }) });
      } },
  ];
}

export function runsPlugin(deps: AssistantPluginDeps, workflowLabel: (id: string) => string): AssistantPlugin {
  return { domain: "runs", tools: [
    { kind: "read", tier: "read", name: "find_runs",
      description: "List recent runs, newest first, filtered by workflow id, status or day (all nullable). Returns run and person references; use find_people to search by a person's name.",
      parameters: findParameters, output: z.strictObject({ runs: z.array(RunRow), more: z.boolean() }), privacy: [],
      async invoke(value, context) {
        const input = findParameters.parse(value);
        const page = deps.search({ q: "", scope: "all", limit: input.limit, facets: {
          ...(input.workflow === null ? {} : { workflow: input.workflow }), ...(input.status === null ? {} : { state: input.status }), ...(input.day === null ? {} : { day: input.day }) } });
        context.assertCurrent();
        return JsonValueSchema.parse({ runs: page.results.map(result => runRow(result, context, workflowLabel)), more: page.totalMatches > page.results.length });
      } },
    ...detailTools(deps, workflowLabel),
  ] };
}
