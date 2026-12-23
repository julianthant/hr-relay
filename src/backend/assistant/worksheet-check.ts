import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { AssistantFailureCode, AssistantWorksheetScope } from "../../models/dashboard/assistant.js";
import type { RunRecord } from "../../models/run/record.js";
import { runCheckBatch, type CheckRuns, type CheckProgress, type CheckTurn } from "./check-batch.js";
import type { RelayFilingEvidence } from "./onbase-filing-evidence.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import { WorksheetCheckArguments } from "./plugins/sessions/index.js";
import type { AssistantReferenceTable } from "./references.js";
import { crossCheckNotice } from "./separations-cross-check-reply.js";
import type { CrossCheckPorts, CrossCheckReply } from "./separations-cross-check.js";
import { exportWorksheetCheck } from "./worksheet-check-export.js";
import { scopedCheckQuestion, type CheckSource, type ScopedCheckDetails } from "./worksheet-check-intent.js";
import { PROPOSED_MODEL_TEXT, type CheckMemory, type CheckPlan } from "./worksheet-check-plan.js";
import { renderCheckFollowUp, renderWorksheetCheck } from "./worksheet-check-reply.js";
import { CHECK_SCOPE_CHANGED, namedCheckScope, readCheckScope, type CheckLibrary, type CheckSubject, type CheckSubjects } from "./worksheet-check-scope.js";

const NO_EMPLOYEE_IDS = "None of those rows has a valid Employee ID, so there is nothing to check.";
const PRESENCE_UNAVAILABLE = "Relay cannot check OnBase for Emergency Contact documents here. To check Relay's own filing records, answer \"filed by Relay\".";

type Presence = Readonly<{
  workflowId: string;
  entry(eid: string): string;
  admittedEid(run: RunRecord): string | undefined;
  runs: CheckRuns<Readonly<{ state: "found" | "not-found" | "uncertain" }>>;
}>;
export type WorksheetCheckRow = CheckSubject & Readonly<{ state: "found" | "not-found" | "uncertain" | "failed" | "unchecked"; run?: RunRecord }>;
export type WorksheetCheckOutcome = Omit<CheckSubjects, "subjects"> & Readonly<{ source: CheckSource; rows: readonly WorksheetCheckRow[];
  stopped: boolean; startRefusal: AssistantFailureCode | undefined; stopUnconfirmed: number }>;
export type WorksheetCheckPorts = Omit<CrossCheckPorts, "workbooks"> & Readonly<{
  workbooks: () => CheckLibrary;
  filings?: (eids: ReadonlySet<string>) => ReadonlyMap<string, RelayFilingEvidence>;
  presence?: Presence;
}>;

function checkFilings(filings: NonNullable<WorksheetCheckPorts["filings"]>, { subjects, ...read }: CheckSubjects): WorksheetCheckOutcome {
  const evidence = filings(new Set(subjects.map(subject => subject.eid)));
  const rows = subjects.map((subject): WorksheetCheckRow => {
    const found = evidence.get(subject.eid);
    return found === undefined ? { ...subject, state: "not-found" } : { ...subject, state: found.state, run: found.run };
  });
  return { ...read, source: "relay-filing", rows, stopped: false, startRefusal: undefined, stopUnconfirmed: 0 };
}

async function checkPresence(source: Presence, { subjects, ...read }: CheckSubjects, turn: CheckTurn): Promise<WorksheetCheckOutcome> {
  const { start, signal, stopped } = turn;
  if (start === undefined) throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
  if (subjects.length === 0) return { ...read, source: "onbase-presence", rows: [], stopped: false, startRefusal: undefined, stopUnconfirmed: 0 };
  let completed = 0;
  const view = (): CheckProgress => ({ messageId: turn.accepted.messageId, completed, total: subjects.length, stopping: stopped(), label: "Worksheet check · Emergency Contact" });
  turn.progress(view);
  try {
    const batch = await runCheckBatch({ rows: subjects, key: subject => subject.eid, runs: source.runs, signal, operatorStopped: stopped,
      admittedKey: run => run.envelope.workflow === source.workflowId && !run.envelope.dryRun ? source.admittedEid(run) : undefined,
      assertOwner: turn.assertOwner, progress: count => {
        completed = count;
        turn.progress(view);
      },
      start: eids => start(turn.accepted, { workflowId: source.workflowId, entries: eids.map(eid => source.entry(eid)) },
        { approvalMode: "ask", signal, assertCurrent: turn.assertCurrent }) });
    const settled = new Map<string, WorksheetCheckRow>();
    for (const { row, run, result } of batch.observations) settled.set(row.eid, { ...row, run, state: result.state === "unavailable" ? "failed" : result.state });
    for (const { row, run } of batch.failed) settled.set(row.eid, { ...row, run, state: "failed" });
    const rows = subjects.map((subject): WorksheetCheckRow => settled.get(subject.eid) ?? { ...subject, state: "unchecked" });
    return { ...read, source: "onbase-presence", rows, stopped: batch.stopped, startRefusal: batch.startRefusal, stopUnconfirmed: batch.stopUnconfirmed };
  } finally { turn.progress(undefined); }
}

type Check = (read: CheckSubjects, turn: CheckTurn) => Promise<WorksheetCheckOutcome>;
function sourceCheck({ filings, presence }: WorksheetCheckPorts, source: CheckSource): string | Check {
  if (source === "onbase-presence") return presence === undefined ? PRESENCE_UNAVAILABLE : (read, turn) => checkPresence(presence, read, turn);
  return filings === undefined ? "Relay's filing records are not available to check." : read => Promise.resolve(checkFilings(filings, read));
}

type Target = Readonly<{ scope: AssistantWorksheetScope; details: ScopedCheckDetails }>;
function checkTarget(library: CheckLibrary, plan: Extract<CheckPlan, { kind: "named" | "scoped" | "confirmed" }>): Target | string {
  if (plan.kind !== "named") return plan;
  const scope = namedCheckScope(library, plan.intent);
  if (typeof scope === "string") return scope;
  if (plan.scope === undefined || canonicalJsonStringify(plan.scope) !== canonicalJsonStringify(scope)) return CHECK_SCOPE_CHANGED;
  return { scope, details: { document: "emergency-contact", source: plan.intent.source } };
}

function answerFollowUp(ports: WorksheetCheckPorts, { question, result }: Extract<CheckPlan, { kind: "follow-up" }>) {
  return question === "export" ? exportWorksheetCheck(ports.workbooks(), result) : renderCheckFollowUp(result, question);
}

const counted = (count: number, one: string, many: string) => `${String(count)} ${count === 1 ? one : many}`;
const CAPTURED = { sheet: "", selected: "selected ", filtered: "matching " } as const;
function proposalText(read: CheckSubjects, kind: AssistantWorksheetScope["kind"], source: CheckSource): string {
  const captured = CAPTURED[kind], rows = counted(read.sourceRows, `${captured}row`, `${captured}rows`);
  return `Check ${counted(read.subjects.length, "person", "people")} (${rows}) in worksheet ${read.worksheetName} of workbook ${read.workbookName} `
    + `for Emergency Contact documents ${source === "relay-filing" ? "filed by Relay" : "currently on file in OnBase"}?`;
}

type CheckReply = CrossCheckReply & Readonly<{ rendered?(replyId: string): void }>;
type PreparedCheck = Readonly<{ prompt: string; execute(parameters: unknown, turn: CheckTurn): Promise<CrossCheckReply> }>;
type ProposalReply = Readonly<{ capture: AssistantWorksheetScope | "named" | undefined; retain: CheckChat["retain"] }>;
function proposeCheck(read: CheckSubjects, { scope, details }: Target, source: CheckSource, reply: ProposalReply): CheckReply {
  if (read.subjects.length === 0) return crossCheckNotice(NO_EMPLOYEE_IDS);
  const parts = [proposalText(read, scope.kind, source), "Reply yes to start."].flatMap(text => crossCheckNotice(text).parts);
  return { parts, modelText: PROPOSED_MODEL_TEXT,
    rendered(replyId: string) { reply.retain({ scope, details, pending: true, proposal: { replyId, capture: reply.capture } }); } };
}

type CheckChat = Readonly<{ worksheet?: AssistantWorksheetScope | undefined; retain(memory: CheckMemory): void; began?(): void }>;
export function prepareWorksheetCheck(ports: WorksheetCheckPorts | undefined, plan: CheckPlan | undefined, references: AssistantReferenceTable,
  { worksheet, retain, began }: CheckChat): CheckReply | PreparedCheck | undefined {
  if (ports === undefined || plan === undefined) return undefined;
  if (plan.kind === "notice") return crossCheckNotice(plan.text);
  if (plan.kind === "follow-up") return answerFollowUp(ports, plan);
  const target = checkTarget(ports.workbooks(), plan);
  if (typeof target === "string") return crossCheckNotice(target);
  const { scope, details } = target, current = readCheckScope(ports.workbooks(), scope);
  if (typeof current === "string") return crossCheckNotice(current);
  const question = scopedCheckQuestion(details);
  if (question !== undefined || details.source === undefined) {
    retain({ scope, details, pending: true });
    return crossCheckNotice(question ?? CHECK_SCOPE_CHANGED);
  }
  const check = sourceCheck(ports, details.source);
  if (typeof check === "string") {
    retain({ scope, details, pending: true });
    return crossCheckNotice(check);
  }
  if (plan.kind !== "confirmed") return proposeCheck(current, target, details.source, { capture: plan.kind === "named" ? "named" : worksheet, retain });
  const workbookRef = references.issue("S", scope.libraryId, "Worksheet check workbook");
  return {
    prompt: `\n\nFor this worksheet check, call start_session once with workflow worksheet-check and entries ["${workbookRef}"]. Relay runs the check locally and provides the reply.`,
    async execute(parameters: unknown, turn: CheckTurn) {
      const batch = WorksheetCheckArguments.safeParse(parameters);
      if (!batch.success || batch.data.entries[0] !== workbookRef) throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
      const read = readCheckScope(ports.workbooks(), scope);
      if (typeof read === "string") return crossCheckNotice(read);
      began?.();
      const outcome = await check(read, turn);
      retain({ scope, details, pending: false, result: { outcome, checkedAt: ports.clock.now().toISOString() } });
      return renderWorksheetCheck(outcome);
    },
  };
}
