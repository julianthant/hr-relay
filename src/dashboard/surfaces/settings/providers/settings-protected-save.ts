import type { RefObject } from "react";
import type { DashboardCommandBinding } from "../../../app/dashboard-app-model.js";
import type { CommandOutcome } from "../../../app/commands/command-executor.js";
import { attemptUnresolved, commandAttemptView } from "../../../app/commands/command-outcome.js";
import { protectedRecovery, protectedSaveLanded, type ProtectedReadbackAttempt } from "./settings-protected-readback.js";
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
  markFailed: (names: readonly ProtectedSettingsName[]) => void,
];
type SaveRefs = readonly [live: () => boolean, pending: RefObject<string | undefined>];
type Available = Extract<EditableSettingsWire["protectedSettings"], { state: "available" }>;
type Retained = ReturnType<DashboardCommandBinding["executor"]["retainedAttempts"]>[number];

export function protectedValue(name: ProtectedSettingsName, raw: string): unknown {
  return ProtectedValueSchemas[name].parse(raw);
}

export function protectedCommand(binding: DashboardCommandBinding, available: Available, draft: ProtectedDraft): ProtectedSettingsAttempt {
  const entries = ProtectedSettingsPatchSchema.parse(Object.fromEntries(Object.entries(draft).map(([name, operation]) => [name,
    operation.kind === "clear" ? { clear: true } : { set: protectedValue(name as ProtectedSettingsName, operation.raw) },
  ])));
  return deepFreeze(ProtectedSettingsCommandRequestSchema.parse({ family: "settings", type: "apply-protected-settings", commandId: crypto.randomUUID(), requestedAt: binding.authority.now(), requestedBy: binding.scope.actorId, source: "settings-surface",
    target: { expectedRevision: available.readback.revision }, payload: { protectedSchemaHash: available.protectedSchemaHash, writeId: crypto.randomUUID(), entries } }));
}

export function codedState(state: "refused" | "unconfirmed", code: "PROTECTED_SETTINGS_DRAFT_INVALID" | "COMMAND_OUTCOME_UNCERTAIN"): SettingsSaveState {
  return { state, code, message: formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text };
}

const evidence = new WeakMap<Retained["request"], "mismatch" | "unavailable" | "verifying">();

export function createProtectedSaver(binding: DashboardCommandBinding | undefined, input: ProtectedInput, [live, pending]: SaveRefs, [setSave, clearDraft, markFailed]: SaveSetters) {
  const release = (landed: boolean, names: readonly string[], unknown = false): void => {
    pending.current = undefined;
    setSave({ state: "idle" });
    clearDraft(names);
    if (unknown) input.onUnconfirmed?.();
    if (!landed) input.onSaveProblem?.(unknown ? settingsSaveFailure(true) : { ...settingsSaveFailure(), title: "Credentials weren't saved" });
  };
  const settleUnknown = (attempt: ProtectedReadbackAttempt): void => {
    if (!binding || !live() || pending.current !== attempt.commandId) return;
    const recovery = protectedRecovery(binding, attempt, input.readCurrent);
    if (!recovery) return;
    setSave(codedState("unconfirmed", "COMMAND_OUTCOME_UNCERTAIN"));
    void recovery.read.then(document => {
      if (!live() || pending.current !== attempt.commandId || !binding.executor.isCurrentAuthority(binding.scope)) return;
      const landed = protectedSaveLanded(attempt, document);
      if (!binding.executor.retainedAttempts().some(item => item.request === recovery.request && attemptUnresolved(item))) return;
      if (!binding.executor.resolve(attempt.commandId, landed, binding.scope)) return;
      if (!landed) evidence.set(recovery.request, document?.protectedSettings.state === "available" ? "mismatch" : "unavailable");
      if (document !== undefined) input.acceptReadback(document);
      release(landed, Object.keys(attempt.payload.entries), document?.protectedSettings.state !== "available");
    });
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
    if (outcome.kind === "conflict") void input.refresh().catch(() => undefined);
    const view = commandAttemptView(outcome);
    if (view.view === "unknown") return settleUnknown(command);
    if (!(view.view === "call-refused" && view.reason === "locked")) pending.current = undefined;
    const next = outcome.kind === "refused" && outcome.reason === "locked" ? settingsScopeRecoveryState() : commandSaveState(outcome);
    setSave(next);
    const names = Object.keys(command.payload.entries).map(name => ProtectedSettingsNameSchema.parse(name));
    if (outcome.kind === "confirmed") {
      const retained = retainedProtectedAttempt(binding);
      if (retained?.request.commandId === command.commandId) evidence.delete(retained.request);
      announce(names, next, document);
    } else markFailed(names);
    const problem = settingsSaveProblem(next, true);
    if (problem) input.onSaveProblem?.(problem);
  };
  return [publish, settleUnknown, release] as const;
}

export function retainedProtectedAttempt(binding: DashboardCommandBinding | undefined): Retained | undefined {
  return binding?.executor.retainedAttempts().find(attempt => (attemptUnresolved(attempt) || evidence.get(attempt.request) === "verifying")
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
      if (matched) evidence.set(request, "verifying");
      return { state: matched ? "matched" : "mismatch", evidence: document };
    },
    publish: outcome => publish(command, outcome, document) });
}

function verifiedAdoption(attempt: ProtectedReadbackAttempt, outcome: CommandOutcome, document: EditableSettingsWire): boolean {
  if (outcome.reply === undefined) return protectedSaveLanded(attempt, document);
  const command = ProtectedSettingsCommandRequestSchema.safeParse(attempt);
  return command.success && protectedReadbackConfirms(command.data, checkedSettingsResult(command.data, outcome.reply), document);
}

type Adoption = {
  current: () => boolean; read: ProtectedInput["readCurrent"]; accept: ProtectedInput["acceptReadback"];
  release: ReturnType<typeof createProtectedSaver>[2];
  unconfirmed: () => void;
  returning: AbortSignal | undefined;
};

export async function adoptRetained(binding: DashboardCommandBinding, retained: Retained,
  settleUnknown: (attempt: ProtectedReadbackAttempt) => void, visit: Adoption): Promise<void> {
  const { executor } = binding;
  const { request, scope } = retained;
  if (request.family !== "settings" || request.type !== "apply-protected-settings") return;
  const current = () => visit.current() && executor.isCurrentAuthority(scope);
  if (retained.state === "pending") await executor.whenSettled(request.commandId);
  const after = executor.retainedAttempts().find(next => next.request === request);
  if (!after || !visit.current()) return;
  if (visit.returning) return verifyOwner(binding, after, visit);
  if (!current()) return;
  if (attemptUnresolved(after)) return settleUnknown(request);
  const confirmed = after.outcome?.kind === "confirmed" ? after.outcome : undefined;
  const recovery = evidence.get(request) ?? retained.outcome?.kind;
  const unknown = !confirmed && (recovery === "unavailable" || recovery === "uncertain");
  return verifySettlement(request, confirmed, unknown, { ...visit, current });
}

async function verifySettlement(request: Extract<Retained["request"], { type: "apply-protected-settings" }>,
  confirmed: CommandOutcome | undefined, unknown: boolean, visit: Adoption): Promise<void> {
  if (confirmed) evidence.set(request, "verifying");
  const names = Object.keys(request.payload.entries);
  let document: EditableSettingsWire;
  try {
    document = await visit.read();
  } catch {
    if (!visit.current()) return;
    return confirmed ? visit.unconfirmed() : visit.release(false, names, unknown);
  }
  if (!visit.current()) return;
  if (confirmed && !verifiedAdoption(request, confirmed, document)) return visit.unconfirmed();
  const landed = confirmed !== undefined || (unknown && protectedSaveLanded(request, document));
  evidence.delete(request);
  visit.accept(document);
  visit.release(landed, names, unknown && !landed);
}

async function verifyOwner(binding: DashboardCommandBinding, attempt: Retained, visit: Adoption) {
  const { request, outcome } = attempt;
  if (request.family !== "settings" || request.type !== "apply-protected-settings" || outcome?.kind !== "uncertain" || outcome.reply !== undefined) return;
  const current = () => visit.current() && binding.executor.isCurrentAuthority(binding.scope);
  if (!current()) return;
  let document: EditableSettingsWire;
  try {
    document = await visit.read(visit.returning);
  } catch {
    if (current()) visit.unconfirmed();
    return;
  }
  if (!current()) return;
  const landed = protectedOwnerProof(attempt, document);
  if (landed === undefined) return visit.unconfirmed();
  if (!binding.executor.resolve(request.commandId, landed, binding.scope, document)) return;
  visit.accept(document);
  visit.release(landed, Object.keys(request.payload.entries));
}
