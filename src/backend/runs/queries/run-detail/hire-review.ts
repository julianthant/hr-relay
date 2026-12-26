import { readRunCheckpoint } from "../../../storage/sqlite/run-continuation.js";
import type { IdentityGateAnswerResolution } from "../../commands/operator-command-ingress.js";
import type { CommandRequest, GateArmAnswerRequest } from "../../../../rules/commands/commands.js";
import { parseCommand } from "../../../../rules/commands/parse-command.js";
import { z } from "zod";
import { HirePlanSchema } from "../../../../models/workflows/onboarding/read-hire-plan.js";
import { SearchPersonMatchOutputSchema } from "../../../../models/systems/ucpath/search-person-match.js";
import { ONBOARDING_WRITE_REVIEW_GATE, OnboardingWriteApprovalSchema } from "../../../../models/workflows/onboarding/read-write-plan.js";
import { OnboardingReadOtherHires } from "../../../../models/workflows/onboarding/read-other-hires.js";
import { OnboardingInput } from "../../../../models/workflows/onboarding/input.js";
import { hireReviewChoices, type HireReviewChoices } from "../../../../rules/onboarding/match-hire-subject.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { directIdentifierDisplay, maskedEid } from "../../../../rules/redaction/redaction.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { requireTrustRun } from "../../trust/run-reader.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { projectDecision, type ServedOption } from "../../decisions/project-decision.js";

const RunModeSchema = z.object({ mode: OnboardingInput.shape.mode });

export function hireReviewFacts(deps: RunDetailQueryDeps, authority: RunRecord) {
  const mode = RunModeSchema.safeParse(authority.input.parsed.value);
  const match = hireReviewCheckpoint(deps, authority, "ucpath-source", { schema: SearchPersonMatchOutputSchema });
  const plan = hireReviewCheckpoint(deps, authority, "hire-plan", { schema: HirePlanSchema });
  const others = hireReviewCheckpoint(deps, authority, "other-hires", { schema: OnboardingReadOtherHires.output });
  return !mode.success || match === undefined || plan === undefined || others === undefined ? undefined
    : { mode: mode.data.mode, match, plan, transactions: others.transactions };
}

const UNCLASSIFIED_HIRE_MATCH = { state: "unclassified" } as const;
const UNCLASSIFIED_MATCH_ERRORS = new Set([
  "UCPath match confirmation has no originating hit",
  "UCPath Search/Match returned duplicate person IDs",
  "UCPath confirmation names a person outside its search hits",
  "UCPath confirmation did not classify every person exactly once",
]);

function safeHireReviewChoices(mode: "new-hire" | "rehire", match: z.infer<typeof SearchPersonMatchOutputSchema>,
  hire: Readonly<{ firstName: string; middleName: string; lastName: string }>): HireReviewChoices | undefined {
  const choices = classifyHireReviewChoices(mode, match, hire);
  if ("state" in choices) return undefined;
  return choices;
}

function classifyHireReviewChoices(mode: "new-hire" | "rehire", match: z.infer<typeof SearchPersonMatchOutputSchema>,
  hire: Readonly<{ firstName: string; middleName: string; lastName: string }>): HireReviewChoices | typeof UNCLASSIFIED_HIRE_MATCH {
  try {
    return hireReviewChoices(mode, match, hire);
  } catch (error) {
    if (error instanceof Error && UNCLASSIFIED_MATCH_ERRORS.has(error.message)) return UNCLASSIFIED_HIRE_MATCH;
    throw error;
  }
}

type OtherHires = z.infer<typeof OnboardingReadOtherHires.output>["transactions"];
type HireNames = Pick<z.infer<typeof HirePlanSchema>["employee"], "firstName" | "middleName" | "lastName"
  | "preferredFirstName" | "preferredMiddleName" | "preferredLastName" | "ssn">;
const nameParts = (first: string, middle: string, last: string) => `last ${last}, first ${first}${middle === "" ? "" : `, middle ${middle}`}`;

export function hireReviewDecision(mode: "new-hire" | "rehire", match: z.infer<typeof SearchPersonMatchOutputSchema>, names: HireNames,
  { arms, gateId, expectedVersion, protectedRoster = false, transactions = [] }: {
    arms: readonly Readonly<{ value: string; label: string; hint?: string }>[];
    gateId: string;
    expectedVersion: number;
    protectedRoster?: boolean;
    transactions?: OtherHires;
  }): RunDecisionWire | undefined {
  const choices = safeHireReviewChoices(mode, match, names);
  if (choices === undefined) return undefined;
  const unconfirmed = match.hits.length > 0 && match.confirmed.length === 0, count = match.hits.length;
  const unpickable = unconfirmed ? match.dropped.filter(hit => !choices.existing.some(person => person.emplId === hit.emplId)) : [];
  const send = (arm: string) => ({ via: "gate-arm" as const, gateNodeId: gateId, expectedVersion, arm });
  const served = arms.flatMap<ServedOption>(arm => {
    if (arm.value === "new-hire" && choices.newHire) return [unconfirmed
      ? { id: arm.value, label: "File as a new hire", send: send(arm.value),
        confirm: { title: "File as a new hire", body: `Rules out all ${String(count)} UCPath ${count === 1 ? "match" : "matches"}.`, confirmLabel: "File new hire", tone: "destructive" as const } }
      : { id: arm.value, label: arm.label, hint: arm.hint, send: send(arm.value) }];
    if (arm.value === "existing-person" && choices.existing.length > 0) return [{ id: arm.value, label: arm.label, send: send(arm.value),
      hint: arm.hint,
      input: { kind: "candidate" as const, table: {
        title: unconfirmed ? "UCPath matches" : "Confirmed UCPath matches",
        columns: [{ id: "name", label: protectedRoster ? "Candidate" : "Name" }, ...unconfirmed ? [{ id: "check", label: "UCPath check" }] : [], { id: "eid", label: "Employee ID" }],
        rows: choices.existing.map((person, index) => {
          const name = protectedRoster ? `Candidate ${String(index + 1)}` : person.name;
          return { id: person.emplId, name, eid: person.emplId, cells: [
            { columnId: "name", value: name }, { columnId: "eid", value: maskedEid(person.emplId) },
            ...person.reason === undefined ? [] : [{ columnId: "check", value: protectedRoster ? "Unconfirmed" : person.reason, tone: "attention" as const }],
          ] };
        }),
      } },
      ...unconfirmed ? { confirm: { title: "Use an unconfirmed employee", body: "Not confirmed in Person Org.",
        confirmLabel: "Use this employee", tone: "destructive" as const } } : {} }];
    return [];
  });
  const ordered = [...served.filter(option => option.id === "existing-person"), ...served.filter(option => option.id !== "existing-person")];
  const legal = nameParts(names.firstName, names.middleName, names.lastName);
  const preferred = nameParts(names.preferredFirstName, names.preferredMiddleName, names.preferredLastName);
  const context = [
    ...protectedRoster ? ["Protected test subject"] : [`Legal: ${legal}`, ...preferred === legal ? [] : [`Preferred: ${preferred}`]],
    ...unconfirmed ? [`UCPath: ${String(count)} ${count === 1 ? "match" : "matches"}, 0 confirmed`, `Searched: ${names.ssn === null ? "name, DOB" : "name, DOB, SSN"}`] : [],
    ...transactions.map((row, index) => protectedRoster ? `Transaction ${String(index + 1)}: ${row.approvalStatus}`
      : `${row.transactionId}: ${row.approvalStatus}, ${row.effectiveDate}, position ${row.positionNumber}`),
    ...unpickable.map(hit => protectedRoster ? `Other match: ${maskedEid(hit.emplId)}`
      : `Other name: ${hit.name} (${directIdentifierDisplay(maskedEid(hit.emplId))}, ${hit.reason})`),
    ...unpickable.length === 0 ? [] : ["If one is this person, cancel and file the rehire by hand in UCPath"],
  ].join(" · ");
  return ordered.length === 0 && unpickable.length === 0 ? undefined : projectDecision("review-before-write", ordered, { context });
}

const STALE_HIRE_REVIEW = "This review changed. Reload it before answering.";

const refused = (code: "invalid-state" | "command-divergent", message: string) => ({ state: "refused" as const, code, message });

export function resolveHireAnswer(deps: RunDetailQueryDeps, answer: GateArmAnswerRequest, journaled: CommandRequest | undefined): IdentityGateAnswerResolution {
  if (journaled !== undefined) {
    const approval = journaled.family === "gate" && journaled.type === "resolve-gate" ? OnboardingWriteApprovalSchema.safeParse(journaled.payload.result.value) : undefined;
    return approval?.success === true && canonicalJsonStringify(journaled.target) === canonicalJsonStringify(answer.target)
      && approval.data.decision === answer.payload.arm && (approval.data.decision === "existing-person" ? approval.data.emplId : undefined) === answer.payload.rowId
      ? { state: "accepted", request: journaled }
      : refused("command-divergent", "command-divergent: this command was already used for a different answer");
  }
  const authority = requireTrustRun(deps.runReader, answer.target.runId);
  if (authority.lifecycle.state !== "parked-gate" || String(authority.lifecycle.gateId) !== String(answer.target.gateId)
    || String(answer.target.gateId) !== ONBOARDING_WRITE_REVIEW_GATE || authority.version !== answer.target.expectedVersion) return refused("invalid-state", STALE_HIRE_REVIEW);
  const review = hireReviewFacts(deps, authority);
  return approveHire(answer, review);
}

function approveHire(answer: GateArmAnswerRequest, review: ReturnType<typeof hireReviewFacts>): IdentityGateAnswerResolution {
  const choices = review === undefined ? undefined : safeHireReviewChoices(review.mode, review.match, review.plan.employee);
  if (review === undefined || choices === undefined) return refused("invalid-state", STALE_HIRE_REVIEW);
  const { arm, rowId } = answer.payload;
  const person = choices.existing.find(entry => entry.emplId === rowId);
  const value = arm === "new-hire" && choices.newHire && rowId === undefined
    ? { decision: "new-hire" as const, ruledOut: review.match.hits.map(hit => hit.emplId).sort() }
    : arm === "existing-person" && person !== undefined ? { decision: "existing-person" as const, emplId: person.emplId, confirmedBy: person.confirmedBy } : undefined;
  const seen = review.transactions.length === 0 ? {} : { transactionIds: review.transactions.map(row => row.transactionId) };
  if (value === undefined) return refused("invalid-state", STALE_HIRE_REVIEW);
  const { commandId, requestedAt, requestedBy, source, target } = answer;
  return { state: "accepted", request: parseCommand({ commandId, requestedAt, requestedBy, source, family: "gate", type: "resolve-gate",
    target, payload: { result: { schemaHash: deriveSchemaHash(OnboardingWriteApprovalSchema, "output"), value: OnboardingWriteApprovalSchema.parse({ ...value, ...seen }) } } }) };
}

export function hireReviewCheckpoint<S extends z.ZodType>(deps: RunDetailQueryDeps, authority: RunRecord, nodeId: string,
  { schema, ownAttempt = false }: { schema: S; ownAttempt?: boolean }): z.infer<S> | undefined {
  const canonical = deps.canonical;
  if (canonical === undefined) return undefined;
  const { envelope } = authority;
  const repositories = canonical.database.authority;
  const stored = ownAttempt && envelope.continuation === undefined
    ? repositories.runCheckpoints.listByAttempt(envelope.workflow, envelope.itemId, nodeId, envelope.attempt)
      .filter(checkpoint => checkpoint.runId === envelope.runId).at(-1)
    : readRunCheckpoint(repositories, envelope, nodeId, true);
  if (stored === undefined || stored.workflowId !== envelope.workflow || stored.itemId !== envelope.itemId
    || stored.attempt > envelope.attempt || stored.descriptorVersion !== envelope.descriptorVersion
    || stored.contractFingerprint !== envelope.contractFingerprint
    || stored.output.schemaHash !== deriveSchemaHash(schema, "output")) return undefined;
  const parsed = schema.safeParse(stored.output.value);
  return parsed.success ? parsed.data : undefined;
}
