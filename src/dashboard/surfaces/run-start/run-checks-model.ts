import { useCallback, useEffect, useRef, useState } from "react";
import { chatGptOcrAvailable } from "../../../models/dashboard/chatgpt-account.js";
import { PreflightSelectionSchema, type PreflightReadinessWire } from "../../../models/preflight/preflight-contract.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { DashboardClientError } from "../../client/errors.js";
import { BOUNDED_READ_BUDGET_MS, CHATGPT_ACCOUNT_READ_DEADLINE_MS, PREFLIGHT_RERUN_DEADLINE_MS, readDeadlineExpired, readWithDeadline } from "../../client/read-deadline.js";
import type { PreflightQueries } from "../../client/queries/preflight-queries.js";
import type { SettingsQueries } from "../../client/queries/settings-queries.js";
import type { ChatGptAccountQueries } from "../../client/queries/chatgpt-account-queries.js";
import { useDashboardCommandBinding } from "../../state/client-context.js";
import { systemClock } from "../../../rules/time/clock.js";
import { CHECK_COPY } from "../settings/preflight/preflight-check-copy.js";
import { runCheckFix } from "../settings/preflight/preflight-remedy-model.js";

export type RunCheckVerdict = "pass" | "warning" | "fail";
export interface RunCheckRow {
  readonly check: string;
  readonly title: string;
  readonly description: string;
  readonly verdict: RunCheckVerdict;
  readonly fix?: Readonly<{ section: string; label: string; target?: string }>;
}

export type RunChecksState =
  | Readonly<{ state: "checking" }>
  | Readonly<{ state: "ready"; rows: readonly RunCheckRow[] }>
  | Readonly<{ state: "unavailable"; message: string }>;

const RANK: Readonly<Record<RunCheckVerdict, number>> = { fail: 0, warning: 1, pass: 2 };

export function runCheckRows(wire: PreflightReadinessWire, ocrAvailable = true): RunChecksState {
  if (wire.state !== "present") return { state: "unavailable", message: wire.reason };
  const rows = wire.report.results.map((result): RunCheckRow => {
    const copy = CHECK_COPY[result.check];
    if (copy === undefined) throw new Error(`Run check "${result.check}" has no readiness copy`);
    const fix = result.status === "fail" ? runCheckFix(result.check) : null;
    const description = result.status === "fail" && fix === null ? copy.description : result.summary;
    return { check: result.check, title: copy.name, description,
      verdict: result.status, ...(fix === null ? {} : { fix }) };
  });
  if (!ocrAvailable) rows.unshift({ check: "ocr.extract", title: "OCR page reading", description: ERROR_CATALOG.PROVIDER_UNAVAILABLE.text, verdict: "fail" });
  return { state: "ready", rows: rows.map((row, index) => ({ row, index })).sort((a, b) => RANK[a.row.verdict] - RANK[b.row.verdict] || a.index - b.index).map(({ row }) => row) };
}

export const runChecksBlocked = (state: RunChecksState): boolean =>
  state.state !== "ready" || state.rows.some(row => row.verdict === "fail");

function isInvalidResponse(cause: DashboardClientError): boolean {
  if (cause.kind === "schema") return cause.code === undefined;
  return cause.kind === "http" && cause.status !== undefined && cause.status >= 200 && cause.status < 300;
}

function httpStatusFailure(cause: DashboardClientError): string | undefined {
  if (cause.kind !== "http" || cause.status === undefined || cause.status < 400) return undefined;
  if ((cause.status === 409 || cause.status === 429) && cause.code?.startsWith("PREFLIGHT_")) return cause.message;
  return `The readiness service returned HTTP ${String(cause.status)}.`;
}

function clientFailure(cause: DashboardClientError): string | undefined {
  if (cause.code === "COMMAND_RESULT_IDENTITY_MISMATCH") return ERROR_CATALOG.COMMAND_RESULT_IDENTITY_MISMATCH.text;
  if (isInvalidResponse(cause)) return "Relay received an invalid readiness response.";
  if (cause.kind === "network") return "Relay lost the connection while checking readiness.";
  return httpStatusFailure(cause);
}

function runCheckFailure(error: unknown, fallback: string): string {
  const cause = error instanceof DashboardClientError && error.cause instanceof DashboardClientError ? error.cause : error;
  if (readDeadlineExpired(cause)) return "The readiness check request timed out.";
  const message = cause instanceof DashboardClientError ? clientFailure(cause) : undefined;
  if (message !== undefined) return message;
  if (error instanceof DashboardClientError && error.code === "SETTINGS_READ_UNAVAILABLE") return ERROR_CATALOG.PREFLIGHT_SETTINGS_UNAVAILABLE.text;
  return fallback;
}

type RunChecksClient = PreflightQueries & Pick<SettingsQueries, "editableSettings"> & Pick<ChatGptAccountQueries, "checkChatGptAccount">;
type Selection = Parameters<PreflightQueries["readPreflight"]>[0];

interface RunChecksScope {
  readonly workflowId: string | undefined;
  readonly active: boolean;
  readonly prepare: boolean;
  readonly open: boolean;
  readonly requiresOcr: boolean;
}

interface ReadInput {
  readonly client: RunChecksClient;
  readonly workflowId: string;
  readonly actorId: string | undefined;
  readonly requiresOcr: boolean;
  readonly posting: boolean;
  readonly asked: Set<string>;
  readonly prepareNow: { readonly current: boolean };
  readonly setState: (state: RunChecksState) => void;
  readonly hold: (workflowId: string | undefined) => void;
}

type ReadRequest = ReadInput & { readonly signal: AbortSignal };

const scopeUnavailable = (): PreflightReadinessWire => ({ state: "unavailable", reason: ERROR_CATALOG.PREFLIGHT_SCOPE_UNAVAILABLE.text });

async function prepareAndReread(input: ReadRequest, selection: Selection, failure: { message: string }): Promise<PreflightReadinessWire | undefined> {
  const { client, workflowId, actorId, signal } = input;
  if (actorId === undefined) return scopeUnavailable();
  failure.message = ERROR_CATALOG.PREFLIGHT_SCOPE_UNAVAILABLE.text;
  const [settings, workflows] = await readWithDeadline(() => Promise.all([client.editableSettings({ retry: true }), client.preflightScopes()]),
    "PREFLIGHT_SCOPE_UNAVAILABLE", BOUNDED_READ_BUDGET_MS);
  if (signal.aborted) return;
  const workflow = workflows.find(candidate => candidate.id === workflowId);
  if (workflow === undefined) return scopeUnavailable();
  if (settings.runtimeStatus.state !== "current") return { state: "unavailable", reason: ERROR_CATALOG.PREFLIGHT_SETTINGS_RESTART_REQUIRED.text };
  input.asked.add(workflowId);
  failure.message = ERROR_CATALOG.PREFLIGHT_RERUN_UNAVAILABLE.text;
  await readWithDeadline(() => client.rerunPreflight({
    commandId: crypto.randomUUID(), requestedAt: systemClock.now().toISOString(), requestedBy: actorId,
    source: "run-start", type: "rerun-preflight", target: {
      expectedConfigFingerprint: settings.activeConfigFingerprint,
      expectedDescriptorFingerprint: workflow.descriptorFingerprint, selection,
    },
  }), "PREFLIGHT_RERUN_UNAVAILABLE", PREFLIGHT_RERUN_DEADLINE_MS);
  if (signal.aborted) return;
  failure.message = ERROR_CATALOG.PREFLIGHT_READ_FAILED.text;
  return client.readPreflight(selection);
}

const readIsFinal = (input: ReadRequest, wire: PreflightReadinessWire): boolean =>
  input.signal.aborted || wire.state === "present" || wire.code === "PREFLIGHT_READ_FAILED" || input.asked.has(input.workflowId);

async function checkReadiness(input: ReadRequest, failure: { message: string }): Promise<PreflightReadinessWire | undefined> {
  const selection = PreflightSelectionSchema.parse({ workflowId: input.workflowId });
  if (!input.posting) {
    const wire = await input.client.readPreflight(selection);
    if (readIsFinal(input, wire)) return wire;
    if (!input.prepareNow.current) { input.hold(input.workflowId); return; }
  }
  return prepareAndReread(input, selection, failure);
}

function readOcrAvailable({ client, requiresOcr, signal }: ReadRequest): Promise<boolean> {
  if (!requiresOcr) return Promise.resolve(true);
  return readWithDeadline(abort => client.checkChatGptAccount(abort, { fresh: true }), "PROVIDER_UNAVAILABLE", CHATGPT_ACCOUNT_READ_DEADLINE_MS, signal)
    .then(status => chatGptOcrAvailable(status) && status.ocrModelAvailable === true, () => false);
}

async function readRunChecks(input: ReadRequest): Promise<RunChecksState | undefined> {
  const failure: { message: string } = { message: ERROR_CATALOG.PREFLIGHT_READ_FAILED.text };
  const provider = readOcrAvailable(input);
  try {
    const [wire, ready] = await Promise.all([checkReadiness(input, failure), provider]);
    return wire === undefined ? undefined : runCheckRows(wire, ready);
  } catch (error: unknown) {
    return { state: "unavailable", message: runCheckFailure(error, failure.message) };
  }
}

function beginRead(input: ReadInput): () => void {
  const controller = new AbortController();
  input.setState({ state: "checking" });
  input.hold(undefined);
  void readRunChecks({ ...input, signal: controller.signal }).then(next => {
    if (next !== undefined && !controller.signal.aborted) input.setState(next);
  });
  return () => controller.abort();
}

export function useRunChecks(client: RunChecksClient, { workflowId, active, prepare, open, requiresOcr }: RunChecksScope) {
  const binding = useDashboardCommandBinding();
  const actorId = binding?.scope.actorId;
  const authority = binding?.authority.epoch;
  const [read, setRead] = useState<Readonly<{ workflowId: string | undefined; requiresOcr: boolean; state: RunChecksState }>>({ workflowId, requiresOcr, state: { state: "checking" } });
  const state: RunChecksState = read.workflowId === workflowId && read.requiresOcr === requiresOcr ? read.state : { state: "checking" };
  const [rerun, setRerun] = useState<Readonly<{ workflowId: string; n: number }>>();
  const handled = useRef(0);
  const [held, setHeld] = useState<string>();
  const [wasOpen, setWasOpen] = useState(open);
  const asked = useRef(new Set<string>());
  const prepareNow = useRef(prepare);
  prepareNow.current = prepare;
  const ask = useCallback((id: string) => setRerun(current => ({ workflowId: id, n: (current?.n ?? 0) + 1 })), []);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) { asked.current.clear(); setHeld(undefined); }
  }
  if (prepare && held !== undefined && held === workflowId) { setHeld(undefined); ask(held); }
  useEffect(() => {
    if (!active || workflowId === undefined) return;
    const posting = rerun !== undefined && rerun.workflowId === workflowId && rerun.n > handled.current;
    if (rerun !== undefined) handled.current = Math.max(handled.current, rerun.n);
    return beginRead({ client, workflowId, actorId, requiresOcr, posting, asked: asked.current, prepareNow,
      setState: next => setRead({ workflowId, requiresOcr, state: next }), hold: setHeld });
  }, [client, workflowId, active, rerun, actorId, authority, requiresOcr]);
  const recheck = useCallback(() => { if (workflowId !== undefined) ask(workflowId); }, [ask, workflowId]);
  return { state, recheck, prepareAfterFix: () => { if (workflowId !== undefined) asked.current.delete(workflowId); } };
}

export function failedCheckSentence(checks: RunChecksState): string | undefined {
  const failed = checks.state === "ready" ? checks.rows.filter(row => row.verdict === "fail").length : 0;
  return failed === 0 ? undefined : `${failed} ${failed === 1 ? "check" : "checks"} failed`;
}
