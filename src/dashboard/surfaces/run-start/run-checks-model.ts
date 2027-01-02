import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatGptOcrAvailable } from "../../../models/dashboard/chatgpt-account.js";
import { PreflightSelectionSchema, type PreflightReadinessWire } from "../../../models/preflight/preflight-contract.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { runCheckFailure } from "./run-check-failure.js";
import { BOUNDED_READ_BUDGET_MS, CHATGPT_ACCOUNT_READ_DEADLINE_MS, PREFLIGHT_RERUN_DEADLINE_MS, readWithDeadline } from "../../client/read-deadline.js";
import type { PreflightQueries } from "../../client/queries/preflight-queries.js";
import type { SettingsQueries } from "../../client/queries/settings-queries.js";
import type { ChatGptAccountQueries } from "../../client/queries/chatgpt-account-queries.js";
import { useDashboardCommandBinding, useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { systemClock } from "../../../rules/time/clock.js";
import { CHECK_COPY } from "../settings/preflight/preflight-check-copy.js";
import { resolveDuoAccess, resolveRunAccess, UNIVERSITY_CHECK_DESCRIPTIONS, withDuoSetup } from "./run-access-model.js";
import type { DuoKeysPort } from "../settings/account/duo-key-change-model.js";
import { runCheckFix } from "../settings/preflight/preflight-remedy-model.js";
export type RunCheckVerdict = "pass" | "warning" | "fail";
export interface RunCheckRow {
  readonly check: string;
  readonly title: string;
  readonly description: string;
  readonly verdict: RunCheckVerdict;
  readonly setup?: true;
  readonly unverified?: true;
  readonly fix?: Readonly<{ section: string; label: string; target?: string }>;
}
export type RunChecksState =
  | Readonly<{ state: "checking" }>
  | Readonly<{ state: "ready"; rows: readonly RunCheckRow[] }>
  | Readonly<{ state: "unavailable"; message: string }>
  | Readonly<{ state: "sample-read-only" }>;
const RANK: Readonly<Record<RunCheckVerdict, number>> = { fail: 0, warning: 1, pass: 2 };
export function runCheckRows(wire: PreflightReadinessWire, ocrAvailable = true): RunChecksState {
  if (wire.state !== "present") return wire.code === "PREFLIGHT_SAMPLE_READ_ONLY" ? { state: "sample-read-only" } : { state: "unavailable", message: wire.reason };
  const rows = wire.report.results.map((result): RunCheckRow => {
    const copy = CHECK_COPY[result.check];
    if (copy === undefined) throw new Error(`Run check "${result.check}" has no readiness copy`);
    if (result.status !== "fail") return { check: result.check, title: copy.name, description: result.summary, verdict: result.status };
    const universityFailure = UNIVERSITY_CHECK_DESCRIPTIONS[result.check];
    if (universityFailure !== undefined) return { check: result.check, title: copy.name, description: universityFailure, verdict: result.status, unverified: true };
    const fix = runCheckFix(result.check);
    return { check: result.check, title: copy.name, description: fix === null ? copy.description : result.summary, verdict: result.status, ...(fix === null ? {} : { fix }) };
  });
  if (!ocrAvailable) rows.unshift({ check: "ocr.extract", title: "OCR page reading", description: ERROR_CATALOG.PROVIDER_UNAVAILABLE.text, verdict: "fail" });
  return { state: "ready", rows: rows.map((row, index) => ({ row, index })).sort((a, b) => RANK[a.row.verdict] - RANK[b.row.verdict] || a.index - b.index).map(({ row }) => row) };
}
export const runChecksBlocked = (state: RunChecksState): boolean =>
  state.state !== "ready" || state.rows.some(row => row.verdict === "fail");
type RunChecksClient = PreflightQueries & Pick<SettingsQueries, "launchSettings"> & Pick<ChatGptAccountQueries, "checkChatGptAccount">;
type Selection = Parameters<PreflightQueries["readPreflight"]>[0];
interface RunChecksScope {
  readonly duoNotSetUp?: boolean | undefined;
  readonly duoKeys?: Pick<DuoKeysPort, "read"> | undefined;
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
  readonly duoKeys: RunChecksScope["duoKeys"];
  readonly asked: Set<string>;
  readonly prepareNow: { readonly current: boolean };
  readonly writable: { readonly current: boolean };
  readonly hold: (workflowId: string | undefined) => void;
}
const scopeUnavailable = (): PreflightReadinessWire => ({ state: "unavailable", reason: ERROR_CATALOG.PREFLIGHT_SCOPE_UNAVAILABLE.text });

async function prepareAndReread(input: ReadInput, selection: Selection, failure: { message: string }, signal: AbortSignal): Promise<PreflightReadinessWire | undefined> {
  const { client, workflowId, actorId } = input;
  if (actorId === undefined) return scopeUnavailable();
  failure.message = ERROR_CATALOG.PREFLIGHT_SCOPE_UNAVAILABLE.text;
  const setup = new AbortController();
  const [settings, workflows] = await readWithDeadline(abort => {
    const either = AbortSignal.any([abort, setup.signal]);
    return Promise.all([client.launchSettings({ retry: true, signal: either }), client.preflightScopes(either)]);
  }, "PREFLIGHT_SCOPE_UNAVAILABLE", BOUNDED_READ_BUDGET_MS, signal).finally(() => setup.abort());
  if (signal.aborted || !input.writable.current) return;
  const workflow = workflows.find(candidate => candidate.id === workflowId);
  if (workflow === undefined) return scopeUnavailable();
  if (settings.runtimeStatus.state !== "current") return { state: "unavailable", reason: ERROR_CATALOG.PREFLIGHT_SETTINGS_RESTART_REQUIRED.text };
  const { configFingerprint } = settings.runtimeStatus.identity;
  input.asked.add(workflowId);
  failure.message = ERROR_CATALOG.PREFLIGHT_RERUN_UNAVAILABLE.text;
  await readWithDeadline(() => client.rerunPreflight({
    commandId: crypto.randomUUID(), requestedAt: systemClock.now().toISOString(), requestedBy: actorId,
    source: "run-start", type: "rerun-preflight", target: {
      expectedConfigFingerprint: configFingerprint,
      expectedDescriptorFingerprint: workflow.descriptorFingerprint, selection,
    },
  }), "PREFLIGHT_RERUN_UNAVAILABLE", PREFLIGHT_RERUN_DEADLINE_MS);
  if (signal.aborted) return;
  failure.message = ERROR_CATALOG.PREFLIGHT_READ_FAILED.text;
  return client.readPreflight(selection, signal);
}

function checkReadiness(input: ReadInput, failure: { message: string }, signal: AbortSignal, wire: PreflightReadinessWire) {
  if (!input.posting) {
    if (signal.aborted || wire.state === "present" || wire.code === "PREFLIGHT_READ_FAILED" || input.asked.has(input.workflowId)) return wire;
    if (!input.prepareNow.current) {
      input.hold(input.workflowId);
      return;
    }
  }
  return prepareAndReread(input, PreflightSelectionSchema.parse({ workflowId: input.workflowId }), failure, signal);
}

function readOcrAvailability(input: ReadInput, signal: AbortSignal): Promise<boolean> {
  if (!input.requiresOcr) return Promise.resolve(true);
  return readWithDeadline(abort => input.client.checkChatGptAccount(abort, { fresh: true }), "PROVIDER_UNAVAILABLE", CHATGPT_ACCOUNT_READ_DEADLINE_MS, signal)
    .then(status => chatGptOcrAvailable(status) && status.ocrModelAvailable === true, () => false);
}

async function readRunChecks(input: ReadInput, signal: AbortSignal): Promise<RunChecksState | undefined> {
  const failure: { message: string } = { message: ERROR_CATALOG.PREFLIGHT_READ_FAILED.text };
  try {
    const initial = await input.client.readPreflight(PreflightSelectionSchema.parse({ workflowId: input.workflowId }), signal);
    if (signal.aborted) return;
    if (!input.writable.current || (initial.state === "unavailable" && initial.code === "PREFLIGHT_SAMPLE_READ_ONLY")) return runCheckRows(initial);
    const readiness = checkReadiness(input, failure, signal, initial);
    if (readiness === undefined) return;
    const [wire, ready] = await Promise.all([readiness, readOcrAvailability(input, signal)]);
    if (wire === undefined || signal.aborted) return;
    const access = await resolveRunAccess(runCheckRows(wire, ready), input.client, signal);
    return await resolveDuoAccess(access, input.duoKeys, signal);
  } catch (error: unknown) {
    return { state: "unavailable", message: runCheckFailure(error, failure.message) };
  }
}

function beginRead(input: ReadInput, setState: (state: RunChecksState) => void): () => void {
  const controller = new AbortController();
  setState({ state: "checking" });
  input.hold(undefined);
  void readRunChecks(input, controller.signal).then(next => {
    if (next !== undefined && !controller.signal.aborted) setState(next);
  });
  return () => controller.abort();
}

const mayPrepare = (active: boolean, binding: ReturnType<typeof useDashboardCommandBinding>, readOnlyReason: ReturnType<typeof useDashboardReadOnlyReason>): boolean =>
  active && binding !== undefined && binding.scope.readOnlyReason === undefined && readOnlyReason === undefined;

export function useRunChecks(client: RunChecksClient, { workflowId, active, prepare, open, requiresOcr, duoNotSetUp, duoKeys }: RunChecksScope) {
  const binding = useDashboardCommandBinding();
  const readOnlyReason = useDashboardReadOnlyReason() ?? binding?.scope.readOnlyReason;
  const eligible = mayPrepare(active, binding, readOnlyReason);
  const writable = useRef(eligible);
  writable.current = eligible;
  const actorId = binding?.scope.actorId;
  const authority = binding?.authority.epoch;
  const scope = useMemo(() => ({ client, workflowId, active, actorId, authority, requiresOcr, eligible, readOnlyReason, duoKeys }),
    [client, workflowId, active, actorId, authority, requiresOcr, eligible, readOnlyReason, duoKeys]);
  const [read, setRead] = useState<Readonly<{ scope: typeof scope; state: RunChecksState }>>();
  const result: RunChecksState = read?.scope === scope ? read.state : { state: "checking" };
  const state = withDuoSetup(result, eligible && duoKeys === undefined, duoNotSetUp);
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
    if (!open) {
      asked.current.clear();
      setHeld(undefined);
    }
  }
  if (active && prepare && held !== undefined && held === workflowId) {
    setHeld(undefined);
    ask(held);
  }
  useEffect(() => {
    const { active, workflowId, client, actorId, requiresOcr } = scope;
    if (!active || workflowId === undefined) return;
    const posting = writable.current && rerun !== undefined && rerun.workflowId === workflowId && rerun.n > handled.current;
    if (rerun !== undefined) handled.current = Math.max(handled.current, rerun.n);
    return beginRead({ client, workflowId, actorId, requiresOcr, posting, duoKeys: scope.duoKeys, asked: asked.current, prepareNow, writable, hold: setHeld },
      next => setRead({ scope, state: next }));
  }, [scope, rerun]);
  const recheck = useCallback(() => {
    if (workflowId !== undefined) ask(workflowId);
  }, [ask, workflowId]);
  const prepareAfterFix = () => {
    if (workflowId !== undefined) asked.current.delete(workflowId);
  };
  return { state, eligible, readOnlyReason, recheck: readOnlyReason === undefined ? recheck : null, prepareAfterFix };
}

export function failedCheckSentence(checks: RunChecksState): string | undefined {
  const failed = checks.state === "ready" ? checks.rows.filter(row => row.verdict === "fail").length : 0;
  return failed === 0 ? undefined : `${failed} ${failed === 1 ? "check" : "checks"} failed`;
}
