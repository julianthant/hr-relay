import type { RefObject } from "react";
import type { DashboardCommandBinding } from "../../../app/dashboard-app-model.js";
import type { CommandExecutionOptions, CommandOutcome } from "../../../app/commands/command-executor.js";
import { attemptUnresolved, commandAttemptView } from "../../../app/commands/command-outcome.js";
import { readBack } from "../../../app/commands/command-readback.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../models/failures/error-catalog.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { ProtectedSettingsCommandRequestSchema } from "../../../../rules/commands/commands.js";
import { PROTECTED_SETTINGS_SET_MARKER, ProtectedSettingsPatchSchema, ProtectedValueSchemas, type ProtectedSettingsName } from "../../../../models/config/protected-settings.js";
import type { EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { checkedSettingsResult, commandSaveState, settingsScopeRecoveryState, protectedReadbackConfirms, settingsSaveFailure, settingsSaveNotice, settingsSaveProblem, type SettingsSaveListener, type SettingsSaveProblemListener, type ProtectedSettingsAttempt, type SettingsSaveState } from "../editor/settings-attempt-model.js";

type ProtectedDraftOperation = { readonly kind: "set"; readonly raw: string } | { readonly kind: "clear" };
export type ProtectedDraft = Partial<Record<ProtectedSettingsName, ProtectedDraftOperation>>;
export type ProtectedInput = {
  actorId: string; readReady: boolean; editable: boolean; document: EditableSettingsWire | undefined; refresh: () => Promise<EditableSettingsWire>; readCurrent: (signal?: AbortSignal) => Promise<EditableSettingsWire>; acceptReadback: (document: EditableSettingsWire) => void; onSaved?: SettingsSaveListener; onSaveProblem?: SettingsSaveProblemListener;
};
export type ProtectedSaveContext = Readonly<{
  binding: DashboardCommandBinding | undefined;
  input: ProtectedInput;
  live: RefObject<boolean>;
  pending: RefObject<string | undefined>;
  readingBack: RefObject<string | undefined>;
  setSave: (save: SettingsSaveState) => void;
  clearDraft: () => void;
  setFailedNames: (names: readonly string[]) => void;
}>;
type ProtectedReadbackAttempt = Pick<ProtectedSettingsAttempt, "commandId" | "target"> & { readonly payload: { readonly entries: Readonly<Record<string, { readonly set: unknown } | { readonly clear: true } | undefined>> } };
type Available = Extract<EditableSettingsWire["protectedSettings"], { state: "available" }>;
type SaveRound = { document: EditableSettingsWire | undefined; entryNames: readonly string[] };
type Retained = ReturnType<DashboardCommandBinding["executor"]["retainedAttempts"]>[number];

const NOT_SAVED_TITLE = "Credentials weren't saved";

export function protectedValue(name: ProtectedSettingsName, raw: string): unknown {
  return ProtectedValueSchemas[name].parse(raw);
}

function protectedSaveLanded(attempt: ProtectedReadbackAttempt, document: EditableSettingsWire | undefined): boolean {
  const served = document?.protectedSettings.state === "available" ? document.protectedSettings : undefined;
  if (served === undefined || served.readback.revision <= attempt.target.expectedRevision) return false;
  const entries = Object.entries(attempt.payload.entries);
  return entries.length > 0 && entries.every(([name, operation]) => {
    const entry = served.entries[name as ProtectedSettingsName];
    if (operation === undefined) return false;
    return "clear" in operation ? entry === undefined : operation.set !== PROTECTED_SETTINGS_SET_MARKER && entry?.value === operation.set;
  });
}

export function protectedCommand(binding: DashboardCommandBinding, available: Available, draft: ProtectedDraft): ProtectedSettingsAttempt {
  const entries = ProtectedSettingsPatchSchema.parse(Object.fromEntries(Object.entries(draft).map(([name, operation]) => [name,
    operation.kind === "clear" ? { clear: true } : { set: protectedValue(name as ProtectedSettingsName, operation.raw) },
  ])));
  return deepFreeze(ProtectedSettingsCommandRequestSchema.parse({ family: "settings", type: "apply-protected-settings", commandId: crypto.randomUUID(), requestedAt: binding.authority.now(), requestedBy: binding.scope.actorId, source: "settings-surface",
    target: { expectedRevision: available.readback.revision }, payload: { protectedSchemaHash: available.protectedSchemaHash, writeId: crypto.randomUUID(), entries } }));
}

export function draftInvalidState(): SettingsSaveState {
  return { state: "refused", code: "PROTECTED_SETTINGS_DRAFT_INVALID", message: formatErrorCatalogFailure(createErrorCatalogFailure("PROTECTED_SETTINGS_DRAFT_INVALID", {})).text };
}

function settleUnknownAttempt(attempt: ProtectedReadbackAttempt, context: ProtectedSaveContext): void {
  const { binding, input, live, pending, readingBack } = context;
  if (readingBack.current === attempt.commandId) return;
  readingBack.current = attempt.commandId;
  context.setSave({ state: "unconfirmed", code: "COMMAND_OUTCOME_UNCERTAIN", message: formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_OUTCOME_UNCERTAIN", {})).text });
  void readBack(input.readCurrent, document => protectedSaveLanded(attempt, document)).then(document => {
    const landed = protectedSaveLanded(attempt, document);
    if (binding !== undefined) binding.executor.resolve(attempt.commandId, landed, binding.scope);
    readingBack.current = undefined;
    if (!live.current) return;
    if (document !== undefined) input.acceptReadback(document);
    pending.current = undefined;
    context.clearDraft(); context.setSave({ state: "idle" });
    if (!landed) input.onSaveProblem?.({ ...settingsSaveFailure(), title: NOT_SAVED_TITLE });
  });
}

async function readbackProtected(request: Parameters<CommandExecutionOptions["readback"]>[0], reply: unknown, round: SaveRound, input: ProtectedInput): Promise<Awaited<ReturnType<CommandExecutionOptions["readback"]>>> {
  if (request.family !== "settings" || request.type !== "apply-protected-settings") return { state: "mismatch", evidence: request };
  const original = ProtectedSettingsCommandRequestSchema.parse(request);
  const result = checkedSettingsResult(original, reply);
  round.entryNames = Object.keys(original.payload.entries);
  round.document = await input.readCurrent();
  return { state: protectedReadbackConfirms(original, result, round.document) ? "matched" : "mismatch", evidence: round.document };
}

function confirmSaved(round: SaveRound, next: SettingsSaveState, context: ProtectedSaveContext): void {
  const document = round.document;
  if (document?.protectedSettings.state !== "available") return;
  context.clearDraft();
  context.input.onSaved?.(settingsSaveNotice(document.protectedSettings.rows.filter(row => round.entryNames.includes(row.name)).map(row => row.name === "ucpathUserId" ? "UCPath username" : row.label), next.state === "applied" && next.replayed));
}

function nextSaveState(outcome: CommandOutcome): SettingsSaveState {
  return outcome.kind === "refused" && outcome.reason === "locked" ? settingsScopeRecoveryState() : commandSaveState(outcome);
}

function publishProtected(command: ProtectedSettingsAttempt, outcome: CommandOutcome, round: SaveRound, context: ProtectedSaveContext & { binding: DashboardCommandBinding }): void {
  const { input } = context;
  if (!context.live.current) return;
  context.binding.feedback(outcome);
  if (round.document !== undefined) input.acceptReadback(round.document);
  if (outcome.kind === "conflict") void input.refresh().catch(() => undefined);
  const view = commandAttemptView(outcome);
  if (view.view === "unknown") { settleUnknownAttempt(command, context); return; }
  if (!(view.view === "call-refused" && view.reason === "locked")) context.pending.current = undefined;
  const next = nextSaveState(outcome); context.setSave(next);
  if (outcome.kind === "confirmed") confirmSaved(round, next, context);
  else context.setFailedNames(Object.keys(command.payload.entries));
  const problem = settingsSaveProblem(next, true);
  if (problem) input.onSaveProblem?.(problem);
}

export function protectedSaveOptions(command: ProtectedSettingsAttempt, context: ProtectedSaveContext & { binding: DashboardCommandBinding }): CommandExecutionOptions {
  const round: SaveRound = { document: undefined, entryNames: [] };
  return {
    scope: context.binding.scope,
    readback: (request, reply) => readbackProtected(request, reply, round, context.input),
    publish: outcome => publishProtected(command, outcome, round, context),
  };
}

export function retainedProtectedAttempt(binding: DashboardCommandBinding | undefined): Retained | undefined {
  return binding?.executor.retainedAttempts().find(attempt => attemptUnresolved(attempt) && attempt.scope.actorId === binding.scope.actorId
    && attempt.request.family === "settings" && attempt.request.type === "apply-protected-settings");
}

export function adoptRetainedAttempt(retained: Retained | undefined, context: ProtectedSaveContext, ownsBusyScope: boolean): void {
  const { binding, input, live, pending } = context;
  const attempt = retained?.request;
  if (binding === undefined || ownsBusyScope || attempt?.family !== "settings" || attempt.type !== "apply-protected-settings") return;
  if (retained?.state === "settled") { settleUnknownAttempt(attempt, context); return; }
  void binding.executor.whenSettled(attempt.commandId).then(() => {
    const after = binding.executor.retainedAttempts().find(next => next.request.commandId === attempt.commandId);
    if (after !== undefined && attemptUnresolved(after)) { settleUnknownAttempt(attempt, context); return; }
    if (!live.current || pending.current !== attempt.commandId) return;
    pending.current = undefined; context.setSave({ state: "idle" });
    void input.readCurrent().then(input.acceptReadback, () => undefined);
    if (after?.outcome?.kind === "confirmed") context.clearDraft();
    else input.onSaveProblem?.({ ...settingsSaveFailure(), title: NOT_SAVED_TITLE });
  });
}
