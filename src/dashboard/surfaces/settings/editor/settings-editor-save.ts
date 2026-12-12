import type { RefObject } from "react";
import type { EditableSettingsLeafWire, EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import type { DashboardCommandBinding } from "../../../app/dashboard-app-model.js";
import type { CommandExecutionOptions } from "../../../app/commands/command-executor.js";
import { readBack } from "../../../app/commands/command-readback.js";
import { settingsRowAt, type RowStore } from "../../../client/subscriptions/row-store.js";
import { routePresentation } from "../routes/settings-routes-model.js";
import { settingTitle } from "../settings-presentation.js";
import { checkedSettingsResult, commandSaveState, ordinaryReadbackState, settingsSaveNotice, type OrdinarySettingsAttempt, type SettingsSaveListener } from "./settings-attempt-model.js";
import { ordinaryReadbackConfirms, type SettingsDraft } from "./settings-draft-model.js";

export type SettingsStream = { rows: RowStore | undefined; stopped: boolean };
type OrdinarySaveContext = Readonly<{
  binding: DashboardCommandBinding;
  leaves: readonly EditableSettingsLeafWire[];
  onSaved: SettingsSaveListener | undefined;
  stream: RefObject<SettingsStream>;
  rowWaiters: Set<() => void>;
  keepProtected: (document: EditableSettingsWire) => EditableSettingsWire;
  snapshot: () => EditableSettingsWire | undefined;
  isLive: () => boolean;
  acceptCurrent: (document: EditableSettingsWire, clearProblem: boolean) => void;
  readCurrent: (signal: AbortSignal) => Promise<EditableSettingsWire>;
  failed: (sent: SettingsDraft, held?: boolean) => void;
  settle: (sent: SettingsDraft) => void;
}>;
type SaveRound = { readDocument: EditableSettingsWire | undefined; joinFailure: unknown };
type SaveRun = Readonly<{ command: OrdinarySettingsAttempt; sent: SettingsDraft; round: SaveRound }>;
type Readback = Awaited<ReturnType<CommandExecutionOptions["readback"]>>;

function announceSaved({ command, sent, round }: SaveRun, replayed: boolean, context: OrdinarySaveContext): void {
  context.settle(sent);
  context.onSaved?.(settingsSaveNotice(context.leaves.filter(leaf => leaf.path in command.payload.patch).map(leaf => leaf.path.startsWith("urls.") ? `${routePresentation(leaf).name} routes` : settingTitle(leaf)), replayed, round.readDocument?.runtimeStatus.state === "restart-required"));
}

async function readbackSaved(command: OrdinarySettingsAttempt, reply: unknown, round: SaveRound, context: OrdinarySaveContext): Promise<Readback> {
  const result = checkedSettingsResult(command, reply);
  if ((result.state !== "applied" && result.state !== "already-applied") || result.settingsRevision === undefined) throw new Error("settings-result-unconfirmed");
  const rows = context.stream.current.rows;
  let document: EditableSettingsWire;
  try {
    document = context.keepProtected(await settingsRowAt(rows, result.settingsRevision, () => context.stream.current.rows !== rows || context.stream.current.stopped, context.rowWaiters));
    round.readDocument = document;
  } catch (error) { round.joinFailure = error; throw error; }
  const readback = ordinaryReadbackState(command, result, document);
  return { state: readback === "confirmed" ? "matched" : readback === "superseded" ? "conflict" : "mismatch", evidence: document };
}

function publishSaved(run: SaveRun, outcome: Parameters<NonNullable<CommandExecutionOptions["publish"]>>[0], context: OrdinarySaveContext): void {
  const { sent, round } = run;
  if (!context.isLive()) return;
  context.binding.feedback(outcome);
  if (round.readDocument !== undefined) {
    round.readDocument = context.keepProtected(round.readDocument);
    context.acceptCurrent(round.readDocument, true);
  }
  const next = commandSaveState(outcome);
  if (next.state === "unconfirmed") return;
  if (next.state !== "applied") { context.failed(sent, round.readDocument !== undefined); return; }
  announceSaved(run, next.replayed, context);
}

function recoverJoinFailure(command: OrdinarySettingsAttempt, sent: SettingsDraft, context: OrdinarySaveContext): void {
  const { binding } = context;
  binding.executor.resolve(command.commandId, false, binding.scope);
  if (!context.isLive()) return;
  const held = context.stream.current.rows?.settings()?.document;
  const shown = context.snapshot();
  if (held !== undefined && (shown === undefined || held.revision > shown.revision)) context.acceptCurrent(context.keepProtected(held), false);
  context.failed(sent, true);
}

async function confirmByRead(command: OrdinarySettingsAttempt, sent: SettingsDraft, context: OrdinarySaveContext): Promise<void> {
  const { binding } = context;
  const served = await readBack<EditableSettingsWire | undefined>(signal => binding.executor.isCurrentAuthority(binding.scope) ? context.readCurrent(signal) : Promise.resolve(undefined),
    document => document === undefined || ordinaryReadbackConfirms(document, command.payload.patch));
  if (!binding.executor.isCurrentAuthority(binding.scope)) return;
  const landed = served !== undefined && ordinaryReadbackConfirms(served, command.payload.patch);
  binding.executor.resolve(command.commandId, landed, binding.scope);
  if (!context.isLive()) return;
  if (!landed) { context.failed(sent); return; }
  context.acceptCurrent(served, true);
  context.settle(sent);
}

export async function runOrdinarySave(command: OrdinarySettingsAttempt, sent: SettingsDraft, context: OrdinarySaveContext): Promise<void> {
  const round: SaveRound = { readDocument: undefined, joinFailure: undefined };
  const options: CommandExecutionOptions = {
    scope: context.binding.scope,
    readback: (_request, reply) => readbackSaved(command, reply, round, context),
    publish: outcome => publishSaved({ command, sent, round }, outcome, context),
  };
  const outcome = await context.binding.executor.execute(command, options);
  if (commandSaveState(outcome).state !== "unconfirmed") return;
  if (round.joinFailure !== undefined) { recoverJoinFailure(command, sent, context); return; }
  await confirmByRead(command, sent, context);
}
