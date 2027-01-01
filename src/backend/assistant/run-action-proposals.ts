import { z } from "zod";
import { AssistantRunActionSchema } from "../../models/run/lifecycle-command.js";
import type { AssistantProposalRow, AssistantReplyPart, AssistantRowResultSchema } from "../../models/dashboard/assistant.js";
import type { RunRecord } from "../../models/run/record.js";
import type { CommandEnvelopeSchema, CommandRequest } from "../../rules/commands/commands.js";
import { parseCommand } from "../../rules/commands/parse-command.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { hasProtectedSubject } from "../runs/start/protected-input.js";
import { AssistantToolRefusal, referenceSchema, type AssistantProposalDraft, type AssistantToolContext } from "./plugins/plugin.js";
import { assistantSkippedRunLink } from "./replies.js";

type RunAction = Extract<AssistantProposalRow["operation"], { kind: "run-action" }>;
type SavedAction = Extract<RunAction, { action: "recheck-write" }>;
type Recheck = Extract<CommandRequest, { type: "recheck-write" }>;
export type SaveDecisionReview =
  | Readonly<{ state: "ineligible" | "unbound" | "no-proof" | "conflict" }>
  | Readonly<{ state: "saved"; reviewed: SavedAction["reviewed"]; evidence: SavedAction["check"]; checkRun: RunRecord;
    date: string; target: Recheck["target"]; transactionId: string; occurrenceKeyDigest: Recheck["payload"]["occurrenceKeyDigest"] }>;
export type ReadSaveDecision = (runId: string, checkId: string | null) => SaveDecisionReview;

export const runActionParameters = z.strictObject({ run: referenceSchema("R"),
  action: z.enum([...AssistantRunActionSchema.options, "answer-save"]), check: referenceSchema("R").nullable() }).refine(
  input => input.action === "answer-save" || input.check === null,
);

const refusal = (text: string): AssistantProposalDraft => ({ label: "", dryRun: false, options: null, effect: null, rows: [],
  failure: { kind: "bullets", items: [[{ kind: "plain", text }]] } });
const noProof = "I don’t have a finished check that proves this record saved in UCPath.";
const conflict = "The UCPath check conflicts with the waiting record. I left the decision unanswered.";

export function prepareRunAction(input: z.output<typeof runActionParameters>, run: RunRecord, context: AssistantToolContext,
  { workflow, display, read }: { workflow: string; display: () => AssistantProposalRow["display"]; read: ReadSaveDecision | undefined }): AssistantProposalDraft {
  const runId = run.envelope.runId, expectedVersion = run.version;
  const base = { dryRun: false, options: null } as const;
  if (input.action !== "answer-save") {
    if (hasProtectedSubject(run.input.parsed.protectedBindings)) throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
    const verb = input.action === "pause" ? "Pause" : input.action === "resume" ? "Resume" : "Cancel";
    return { ...base, label: `${verb} ${workflow}`, effect: { label: "Changes", value: "This run in the queue", line: "Changes only this run in the queue." }, rows: [{ title: run.displayName ?? workflow,
      display: display(), operation: { kind: "run-action", runId, expectedVersion, action: input.action } }] };
  }
  return prepareSaveAnswer(input, run, context, read);
}

function prepareSaveAnswer(input: z.output<typeof runActionParameters>, run: RunRecord, context: AssistantToolContext, read: ReadSaveDecision | undefined): AssistantProposalDraft {
  if (run.lifecycle.state !== "parked-write") return refusal("I can only answer a waiting UCPath save decision.");
  if (hasProtectedSubject(run.input.parsed.protectedBindings)) return refusal(noProof);
  const check = input.check === null ? null : context.references.resolve(input.check, ["R"]);
  const proof = read?.(run.envelope.runId, check?.target ?? null);
  return saveAnswer(run, check, proof);
}

function saveAnswer(run: RunRecord, check: { version?: number } | null, proof: SaveDecisionReview | undefined): AssistantProposalDraft {
  const runId = run.envelope.runId, expectedVersion = run.version;
  const base = { dryRun: false, options: null } as const;
  if (proof?.state === "ineligible") return refusal("I can only answer a waiting UCPath save decision.");
  if (proof?.state === "unbound") return refusal("I cannot prove which UCPath transaction belongs to this decision.");
  if (proof?.state === "conflict") return refusal(conflict);
  if (proof?.state !== "saved" || check === null || proof.target.expectedVersion !== expectedVersion
    || (check.version !== undefined && check.version !== proof.evidence.version)) return refusal(noProof);
  return { ...base, label: "Saved in UCPath", effect: null, reply: [{ kind: "bullets", items: [[
    { kind: "plain", text: `UCPath shows ${proof.transactionId} saved ${proof.date}. ` },
    assistantSkippedRunLink(proof.checkRun, "Check in UCPath"),
  ]] }, { kind: "text", runs: [{ kind: "plain", text: "Reply yes to answer ‘Saved in UCPath’." }] }], rows: [{
    title: "Saved in UCPath", display: { kind: "request" }, operation: { kind: "run-action", runId, expectedVersion,
      action: "recheck-write", check: proof.evidence, reviewed: proof.reviewed },
  }] };
}

export function runActionCommand(identity: z.input<typeof CommandEnvelopeSchema>,
  operation: RunAction, run: RunRecord, read: ReadSaveDecision | undefined): { command: CommandRequest; check?: () => void } {
  if (run.version !== operation.expectedVersion || hasProtectedSubject(run.input.parsed.protectedBindings))
    throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
  if (operation.action !== "recheck-write") return { command: parseCommand({ ...identity, family: "run", type: operation.action,
    target: { runId: operation.runId, expectedVersion: operation.expectedVersion } }) };
  const requireProof = () => {
    const proof = read?.(operation.runId, operation.check.runId);
    if (proof?.state !== "saved" || proof.reviewed !== operation.reviewed
      || canonicalJsonStringify(proof.evidence) !== canonicalJsonStringify(operation.check))
      throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_CHANGED");
    return proof;
  };
  const proof = requireProof();
  return { command: parseCommand({ ...identity, family: "run", type: "recheck-write", target: proof.target,
    payload: { occurrenceKeyDigest: proof.occurrenceKeyDigest, transactionId: proof.transactionId, assistantEvidence: proof.evidence, operatorConfirmedSaved: true } }), check: requireProof };
}

export function saveDecisionAnswerReply(result: z.output<typeof AssistantRowResultSchema> | undefined): { modelText: string; parts: AssistantReplyPart[] } {
  const text = result?.state === "applied" ? "I sent your Saved answer. It will appear in Logs once Relay verifies the selected transaction number and records your answer."
    : result?.state === "unknown" ? "I could not confirm the answer was sent. Check the run in Logs."
      : "The save decision could no longer be verified. I left it unanswered.";
  return { modelText: text, parts: [{ kind: "text", runs: [{ kind: "plain", text }] }] };
}
