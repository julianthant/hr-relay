import type { RunExistence } from "../../../models/config/authority.js";
import type { NotificationRecord } from "../../../models/notifications/notifications.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { NotificationDisplayContextSchema, type NotificationDisplayContext } from "../../../models/dashboard/notification-wire.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { resolveResultTitle, resolveSubjectTitle, type SubjectCheckpointSource } from "../projections/run-subject-title.js";
import { assertRunStateTimelineCompatible, type RunTimelineEvidenceSource } from "./run-timeline-compatibility.js";
import { runStatePresentation } from "../projections/run-state-presentation.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { RunRecord } from "../../../models/run/record.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import type { RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import { LogIdentityRefusedError, ProjectionDegradedError } from "../commands/refusals.js";
import { privateRunTitle, runCanaryValueTest, serveRunProjection } from "../projections/served-run-projection.js";
import { z } from "zod";
import { EidSchema } from "../../../rules/identity/ids.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";

type DisplayDependencies = {
  read(id: string): RunExistence;
  descriptor(workflowId: string): AnyWorkflowDescriptor | undefined;
  privacyDescriptor?(workflowId: string): AnyWorkflowDescriptor | undefined;
  receipt(runId: string): RunEvidenceReceipt | undefined;
  checkpoints: { listByAttempt(workflowId: string, itemId: string, nodeId: string, attempt: number): readonly RunCheckpointRecord[] };
  presentation: RunTimelineEvidenceSource["authority"];
  runStateFacts: Parameters<typeof runStatePresentation>[1];
  command: (id: string) => CommandRequest | undefined;
};

export function createNotificationDisplayContext(deps: DisplayDependencies) {
  const held = new Map<string, { actor: string; notificationVersion: number; runId: string; runVersion: number; evidence: number; context: NotificationDisplayContext }>();
  return (record: NotificationRecord, revision: (id: string) => number | undefined, read: DisplayDependencies["read"],
    command: DisplayDependencies["command"] = deps.command): NotificationDisplayContext =>
    notificationDisplayContext(record, { ...deps, read, command }, run => {
      const prior = held.get(record.notificationId);
      const { version: runVersion, envelope: { runId } } = run;
      const evidence = revision(runId);
      if (prior?.actor === record.actorId && prior.notificationVersion === record.version && prior.runId === runId
        && prior.runVersion === runVersion && prior.evidence === evidence) return prior.context;
      const context = runDisplayContext(run, deps);
      if (evidence !== undefined) {
        if (held.size >= 1024 && prior === undefined) {
          const oldest = held.keys().next().value;
          if (oldest !== undefined) held.delete(oldest);
        }
        held.set(record.notificationId, { actor: record.actorId, notificationVersion: record.version, runId, runVersion, evidence, context });
      }
      return context;
    });
}

export function notificationDisplayContext(record: NotificationRecord, deps: DisplayDependencies,
  projectRun: (run: RunRecord) => NotificationDisplayContext = run => runDisplayContext(run, deps)): NotificationDisplayContext {
  const link = record.links[0];
  if (link === undefined || link.kind === "storage" || link.kind === "bulk-result") return { state: "not-applicable" };
  const runId = notificationDisplayRunId(record, deps.command);
  if (runId === undefined) return { state: "unavailable" };
  const current = deps.read(runId);
  return current.state === "present" ? projectRun(current.run) : { state: "unavailable" };
}

export function notificationDisplayRunId(record: NotificationRecord, command: DisplayDependencies["command"]): string | undefined {
  const link = record.links[0];
  if (link === undefined || link.kind === "storage" || link.kind === "bulk-result") return undefined;
  return link.kind === "recovery" || link.kind === "command-result" ? commandRunId(command(link.commandId)) : link.runId;
}

const PersonInputSchema = z.looseObject({ emplId: z.unknown().optional(), ucpathId: z.unknown().optional(), email: z.unknown().optional() });
const EmailSchema = z.email();

export function notificationPersonKey(record: NotificationRecord, read: DisplayDependencies["read"]): string | undefined {
  const link = record.links[0];
  if (link === undefined || !("runId" in link)) return undefined;
  const current = read(link.runId);
  if (current.state !== "present" || retainedRunProtectedBindings(current.run).length > 0) return undefined;
  const input = PersonInputSchema.safeParse(current.run.input.parsed.value);
  if (!input.success) return undefined;
  const eid = EidSchema.safeParse(input.data.emplId ?? input.data.ucpathId), email = EmailSchema.safeParse(input.data.email);
  const person = eid.success ? { kind: "eid", value: String(eid.data) } : email.success ? { kind: "email", value: email.data.toLowerCase() } : undefined;
  if (person === undefined) return undefined;
  const withheld = runCanaryValueTest(current.run, id => {
    const parent = read(id);
    return parent.state === "present" ? parent.run : undefined;
  });
  return withheld(person.value) ? undefined : `${person.kind}:${sha256Hex(`notification-person:v1\0${person.kind}\0${person.value}`)}`;
}

function runDisplayContext(run: RunRecord, deps: DisplayDependencies): NotificationDisplayContext {
  return serveRunProjection(NotificationDisplayContextSchema, projectDisplayContext(run, deps), run, id => {
    const parent = deps.read(id);
    return parent.state === "present" ? parent.run : undefined;
  });
}

function unavailableDisplay(run: RunRecord): NotificationDisplayContext {
  const subject = retainedRunProtectedBindings(run).length === 0 ? run.displayName : undefined;
  return subject === undefined ? { state: "workflow-only", workflow: UNAVAILABLE_WORKFLOW_LABEL }
    : { state: "available", workflow: UNAVAILABLE_WORKFLOW_LABEL, subject };
}

function subjectDisplay(run: RunRecord, descriptor: AnyWorkflowDescriptor, deps: DisplayDependencies,
  runState: () => ReturnType<typeof runStatePresentation>): NotificationDisplayContext {
  const { workflow, itemId } = run.envelope;
  const workflowOnly = { state: "workflow-only", workflow: descriptor.label } as const;
  if (run.displayName !== undefined && retainedRunProtectedBindings(run).length === 0) return { state: "available", workflow: descriptor.label, subject: run.displayName };
  if (descriptor.titleProjection !== undefined) {
    try {
      const subject = resolveResultTitle(descriptor, run, deps.receipt(run.envelope.runId));
      return subject === undefined ? workflowOnly : { state: "available", workflow: descriptor.label, subject };
    } catch (error) {
      if (error instanceof ProjectionDegradedError) return workflowOnly;
      throw error;
    }
  }
  const subject = resolveSubjectTitle(descriptor.subjectProjection, { workflowId: workflow, itemId }, {
    latestCheckpoint: (workflowId, item, nodeId) => deps.checkpoints.listByAttempt(workflowId, item, nodeId, run.envelope.attempt)
      .filter(row => row.attempt === run.envelope.attempt && row.runId === run.envelope.runId
        && row.contractFingerprint === run.envelope.contractFingerprint
        && (row.claimGeneration === undefined || row.claimGeneration <= run.claimGeneration))
      .at(-1),
  } satisfies SubjectCheckpointSource) ?? runState().admission?.title ?? undefined;
  return subject === undefined ? { state: "workflow-only", workflow: descriptor.label } : { state: "available", workflow: descriptor.label, subject };
}

function projectDisplayContext(run: RunRecord, deps: DisplayDependencies): NotificationDisplayContext {
  const { workflow } = run.envelope;
  const descriptor = deps.descriptor(workflow);
  const title = privateRunTitle(run, id => id === workflow ? descriptor : deps.descriptor(id), id => {
    const parent = deps.read(id);
    return parent.state === "present" ? parent.run : undefined;
  }, deps.privacyDescriptor?.bind(deps));
  if (title !== undefined) return { state: "workflow-only", workflow: title };
  if (descriptor === undefined) return unavailableDisplay(run);
  const workflowOnly = { state: "workflow-only", workflow: descriptor.label } as const;
  let state: ReturnType<typeof runStatePresentation> | undefined;
  const runState = () => state ??= runStatePresentation(run, deps.runStateFacts);
  if (descriptor.version !== run.envelope.descriptorVersion || descriptor.contractFingerprint !== run.envelope.contractFingerprint) {
    if (descriptor.timeline === undefined) return workflowOnly;
    try {
      assertRunStateTimelineCompatible(run, descriptor.timeline, deps.presentation, runState().steps);
    } catch (error) {
      if (error instanceof LogIdentityRefusedError) return workflowOnly;
      throw error;
    }
  }
  return subjectDisplay(run, descriptor, deps, runState);
}

function commandRunId(request: CommandRequest | undefined): string | undefined {
  if (request === undefined || !("target" in request) || !("runId" in request.target)) return undefined;
  return request.target.runId;
}
