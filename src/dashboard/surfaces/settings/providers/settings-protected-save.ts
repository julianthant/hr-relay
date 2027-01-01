import type { RefObject } from "react";
import type { DashboardCommandBinding } from "../../../app/dashboard-app-model.js";
import type { CommandOutcome } from "../../../app/commands/command-executor.js";
import { attemptUnresolved, commandAttemptView } from "../../../app/commands/command-outcome.js";
import { protectedRecovery, type ProtectedReadbackAttempt } from "./settings-protected-readback.js";
import { protectedOwnerProof } from "../../../app/commands/protected-settings-owner.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../models/failures/error-catalog.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { ProtectedSettingsCommandRequestSchema } from "../../../../rules/commands/commands.js";
import { ProtectedSettingsNameSchema, ProtectedSettingsPatchSchema, ProtectedValueSchemas, type ProtectedSettingsName } from "../../../../models/config/protected-settings.js";
import type { EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import {
  checkedSettingsResult, commandSaveState, protectedReadbackConfirms, settingsScopeRecoveryState, settingsSaveFailure, settingsSaveNotice, settingsSaveProblem,
  type SettingsSaveListener, type SettingsSaveProblemListener, type ProtectedSettingsAttempt, type SettingsSaveState,
} from "../editor/settings-attempt-model.js";
import { UNIVERSITY_CREDENTIAL_LABELS } from "../editor/ui-settings-records-labels.js";

type ProtectedDraftOperation = { readonly kind: "set"; readonly raw: string; readonly explicit?: boolean } | { readonly kind: "clear" };
export type ProtectedDraft = Partial<Record<ProtectedSettingsName, ProtectedDraftOperation>>;
export type ProtectedInput = {
  descriptorFingerprint?: string; actorId: string; readReady: boolean; editable: boolean; document: EditableSettingsWire | undefined;
  refresh: () => Promise<EditableSettingsWire>; readCurrent: (signal?: AbortSignal) => Promise<EditableSettingsWire>;
  onUnconfirmed?: () => void;
  acceptReadback: (document: EditableSettingsWire) => void; onSaved?: SettingsSaveListener; onSaveProblem?: SettingsSaveProblemListener;
};
type SaveSetters = readonly [
  setSave: (save: SettingsSaveState) => void,
  clearDraft: (names: readonly string[]) => void,
  markFailed: (names: readonly ProtectedSettingsName[]) => boolean,
];
type SaveRefs = readonly [live: () => boolean, pending: RefObject<string | undefined>];
type Available = Extract<EditableSettingsWire["protectedSettings"], { state: "available" }>;
type Retained = ReturnType<DashboardCommandBinding["executor"]["retainedAttempts"]>[number];

export function protectedValue(name: ProtectedSettingsName, raw: string): unknown {
  return ProtectedValueSchemas[name].parse(raw);
}

export function protectedCommand(binding: DashboardCommandBinding, available: Available, draft: ProtectedDraft): ProtectedSettingsAttempt {
  const entries = ProtectedSettingsPatchSchema.parse(Object.fromEntries(Object.entries(draft).map(([name, operation]) => [name,
    operation.kind === "clear" ? { clear: true } : { set: protectedValue(ProtectedSettingsNameSchema.parse(name), operation.raw) },
  ])));
  return deepFreeze(ProtectedSettingsCommandRequestSchema.parse({ family: "settings", type: "apply-protected-settings", commandId: crypto.randomUUID(), requestedAt: binding.authority.now(), requestedBy: binding.scope.actorId, source: "settings-surface",
    target: { expectedRevision: available.readback.revision }, payload: { protectedSchemaHash: available.protectedSchemaHash, writeId: crypto.randomUUID(), entries } }));
}

export function codedState(state: "refused" | "unconfirmed", code: "PROTECTED_SETTINGS_DRAFT_INVALID" | "COMMAND_OUTCOME_UNCERTAIN"): SettingsSaveState {
  return { state, code, message: formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text };
}

const verifying = new WeakSet<Retained["request"]>();

function recoverDocument(owner: DashboardCommandBinding, request: Retained["request"], input: ProtectedInput, document: EditableSettingsWire | undefined) {
  const retained = retainedProtectedAttempt(owner);
  if (!retained || retained.request !== request || request.family !== "settings" || request.type !== "apply-protected-settings") return;
  const names = Object.keys(request.payload.entries);
  if (document?.protectedSettings.state !== "available") input.onUnconfirmed?.();
  if (document !== undefined) input.acceptReadback(document);
  const confirmed = document && protectedOwnerProof(retained, document) && owner.executor.resolve(request.commandId, true, owner.scope, document);
  return { names, confirmed };
}

function refreshConflict(input: ProtectedInput, outcome: CommandOutcome): void {
  if (outcome.kind === "conflict") void input.refresh().catch(() => undefined);
}

function whenVisible(run: () => void): void {
  if (document.visibilityState === "hidden") document.addEventListener("visibilitychange", run, { once: true });
  else run();
}

export function createProtectedSaver(binding: DashboardCommandBinding | undefined, input: ProtectedInput, [live, pending]: SaveRefs, [setSave, clearDraft, markFailed]: SaveSetters) {
  const release = (landed: boolean, names: readonly string[], unlanded?: Retained): void => {
    pending.current = undefined;
    const outcome = unlanded && binding?.executor.isCurrentAuthority(unlanded.scope) ? unlanded.outcome : undefined;
    const kept = outcome && markFailed(names.map(name => ProtectedSettingsNameSchema.parse(name))) ? outcome : undefined;
    setSave(kept ? commandSaveState(kept) : { state: "idle" });
    if (!kept) clearDraft(names);
    const settled = unlanded?.outcome;
    if (settled) whenVisible(() => { if (live()) refreshConflict(input, settled); });
    if (!landed) input.onSaveProblem?.({ ...settingsSaveFailure(), title: "Credentials weren't saved" });
  };
  const settleUnknown = async (attempt: ProtectedReadbackAttempt): Promise<void> => {
    if (!binding || !live() || pending.current !== attempt.commandId) return;
    const recovery = protectedRecovery(binding, attempt, input.readCurrent);
    if (!recovery) return;
    setSave(codedState("unconfirmed", "COMMAND_OUTCOME_UNCERTAIN"));
    const document = await recovery.read;
    if (!live() || pending.current !== attempt.commandId || !binding.executor.isCurrentAuthority(binding.scope)) return;
    const result = recoverDocument(binding, recovery.request, input, document);
    if (result?.confirmed) release(true, result.names);
    else if (result) clearDraft(result.names);
  };
  const announce = (names: readonly string[], next: SettingsSaveState, document: EditableSettingsWire | undefined): void => {
    if (document?.protectedSettings.state !== "available") return;
    clearDraft(names);
    input.onSaved?.(settingsSaveNotice(document.protectedSettings.rows.filter(row => names.includes(row.name)).map(row => UNIVERSITY_CREDENTIAL_LABELS[row.name] ?? row.label),
      next.state === "applied" && next.replayed));
  };
  const publish = (command: ProtectedSettingsAttempt, outcome: CommandOutcome, document: EditableSettingsWire | undefined): void => {
    if (!live()) return;
    binding?.feedback(outcome);
    if (document !== undefined) input.acceptReadback(document);
    refreshConflict(input, outcome);
    const view = commandAttemptView(outcome);
    if (view.view === "unknown") return void settleUnknown(command);
    if (!(view.view === "call-refused" && view.reason === "locked")) pending.current = undefined;
    const next = outcome.kind === "refused" && outcome.reason === "locked" ? settingsScopeRecoveryState() : commandSaveState(outcome);
    setSave(next);
    const names = Object.keys(command.payload.entries).map(name => ProtectedSettingsNameSchema.parse(name));
    if (outcome.kind === "confirmed") {
      const retained = retainedProtectedAttempt(binding);
      if (retained?.request.commandId === command.commandId) verifying.delete(retained.request);
      announce(names, next, document);
    } else markFailed(names);
    const problem = settingsSaveProblem(next, true);
    if (problem) input.onSaveProblem?.(problem);
  };
  return [publish, settleUnknown, release] as const;
}

export function retainedProtectedAttempt(binding: DashboardCommandBinding | undefined, pending?: string): Retained | undefined {
  return binding?.executor.retainedAttempts().find(attempt => (attempt.request.commandId === pending || attemptUnresolved(attempt) || verifying.has(attempt.request))
    && attempt.request.family === "settings" && attempt.request.type === "apply-protected-settings");
}

export async function executeProtected(binding: DashboardCommandBinding, command: ProtectedSettingsAttempt, input: ProtectedInput, publish: ReturnType<typeof createProtectedSaver>[0]): Promise<void> {
  let document: EditableSettingsWire | undefined;
  await binding.executor.execute(command, { scope: binding.scope,
    readback: async (request, reply) => {
      const result = checkedSettingsResult(command, reply);
      if (!binding.executor.isCurrentAuthority(binding.scope)) return { state: "mismatch", evidence: undefined };
      document = await input.readCurrent();
      const matched = binding.executor.isCurrentAuthority(binding.scope) && protectedReadbackConfirms(command, result, document);
      if (matched) verifying.add(request);
      return { state: matched ? "matched" : "mismatch", evidence: document };
    },
    publish: outcome => publish(command, outcome, document) });
}

type Adoption = {
  current: () => boolean; read: ProtectedInput["readCurrent"]; accept: ProtectedInput["acceptReadback"];
  release: ReturnType<typeof createProtectedSaver>[2];
  unconfirmed: (readFailed: boolean) => void;
  again: boolean;
  returning: AbortSignal | undefined;
};

export async function adoptRetained(binding: DashboardCommandBinding, retained: Retained,
  settleUnknown: (attempt: ProtectedReadbackAttempt) => Promise<void>, visit: Adoption): Promise<void> {
  const { executor } = binding;
  const { request, scope } = retained;
  if (request.family !== "settings" || request.type !== "apply-protected-settings") return;
  const current = () => visit.current() && executor.isCurrentAuthority(scope);
  if (retained.state === "pending") await executor.whenSettled(request.commandId);
  const after = executor.retainedAttempts().find(next => next.request === request);
  if (!after || !visit.current() || (!visit.returning && !current())) return;
  if (!attemptUnresolved(after) && after.outcome?.kind !== "confirmed") return visit.release(false, Object.keys(request.payload.entries), after);
  if (visit.returning) return verifyOwner(binding, after, visit);
  if (attemptUnresolved(after)) {
    await settleUnknown(request);
    if (visit.again && current()) visit.unconfirmed(false);
    return;
  }
  verifying.add(request);
  return verifyOwner(binding, after, visit);
}

async function verifyOwner(binding: DashboardCommandBinding, attempt: Retained, visit: Adoption) {
  const { request, outcome } = attempt;
  if (request.family !== "settings" || request.type !== "apply-protected-settings" || !outcome) return;
  const { view } = commandAttemptView(outcome);
  if (view !== "unknown" && view !== "landed") return;
  const current = () => visit.current() && binding.executor.isCurrentAuthority(binding.scope);
  if (!current()) return;
  let document: EditableSettingsWire;
  try {
    document = await visit.read(visit.returning);
  } catch {
    if (current()) visit.unconfirmed(true);
    return;
  }
  if (!current()) return;
  if (!protectedOwnerProof(attempt, document)) {
    if (outcome.reply === undefined) visit.accept(document);
    return visit.unconfirmed(false);
  }
  if (view === "unknown" && !binding.executor.resolve(request.commandId, true, binding.scope, document)) return visit.unconfirmed(false);
  verifying.delete(request);
  visit.accept(document);
  visit.release(true, Object.keys(request.payload.entries));
}
