import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { Clock } from "../../../rules/time/clock.js";
import { PreflightAdmissionRefusal, PreflightEvidenceExpiredError, PreflightEvidenceMissingError, type PreflightAdmission, type PreflightAdmissionScope } from "../../../rules/preflight/preflight-admission.js";
import { PreflightRerunCommandRequestSchema, PreflightRerunCommandResultWireSchema, PreflightSelectionSchema, type PreflightReadinessWire, type PreflightSelection } from "../../../models/preflight/preflight-contract.js";
import { createPreflightCommandReplay, type createPreflightAuthority } from "../../../models/preflight/preflight.js";
import type { InstanceSelection } from "../../../models/run/envelope.js";
import type { z } from "zod";

type Result = z.infer<typeof PreflightRerunCommandResultWireSchema>;
export interface PreflightReportRuntime {
  readonly admission: Pick<PreflightAdmission, "read" | "prepare">;
  currentScope(workflowId?: string, requestedInstance?: InstanceSelection): PreflightAdmissionScope;
}

const RERUN_WINDOW_MS = 60_000;
const RERUN_WINDOW_LIMIT = 6;

export class PreflightRerunRefusedError extends Error {
  constructor(readonly reason: "active" | "rate-limited") {
    super(reason === "active" ? "one preflight rerun is already active"
      : `preflight reruns are limited to ${String(RERUN_WINDOW_LIMIT)} starts per minute`);
    this.name = "PreflightRerunRefusedError";
  }
}

function rerunReplay(clock: Clock) {
  const starts: number[] = [];
  let active = false;
  return createPreflightCommandReplay<Result>({
    admit() {
      if (active) throw new PreflightRerunRefusedError("active");
      const now = clock.monotonicMs();
      while (starts[0] !== undefined && starts[0] <= now - RERUN_WINDOW_MS) starts.shift();
      if (starts.length >= RERUN_WINDOW_LIMIT) throw new PreflightRerunRefusedError("rate-limited");
      starts.push(now);
      active = true;
      return () => { active = false; };
    },
    divergent: () => new PreflightAdmissionRefusal("scope-mismatch", "Preflight command was replayed with a divergent request."),
    busy: () => new PreflightAdmissionRefusal("unavailable", "Preflight command capacity is occupied by active reruns."),
  });
}

type ReportOptions = Readonly<{
  dashboard: ReturnType<typeof createPreflightAuthority>; runtime: PreflightReportRuntime; clock: Clock;
}>;

function reportHistory(input: ReportOptions) {
  const lastCompleted = new Map<string, Extract<PreflightReadinessWire, { state: "present" }>["report"]>();
  const current = (selection: PreflightSelection) => input.runtime.currentScope(selection.workflowId, selection.requestedInstance);
  const remember = (selection: PreflightSelection, report: Extract<PreflightReadinessWire, { state: "present" }>["report"]): void => {
    const key = canonicalJsonStringify(selection);
    lastCompleted.delete(key);
    if (lastCompleted.size >= 256) lastCompleted.delete(lastCompleted.keys().next().value as string);
    lastCompleted.set(key, report);
  };
  return { current, remember,
    read: (selection?: PreflightSelection): PreflightReadinessWire => {
      const selected = selection === undefined ? undefined : PreflightSelectionSchema.parse(selection);
      let previous = selected === undefined ? undefined : lastCompleted.get(canonicalJsonStringify(selected));
      try {
        if (selected !== undefined) {
          const report = input.runtime.admission.read(current(selected));
          remember(selected, report);
          return { state: "present", report };
        }
        const report = input.dashboard.readLatest();
        previous = report;
        if (input.runtime.currentScope().configFingerprint !== report.configFingerprint) throw new PreflightAdmissionRefusal("stale", "Settings changed; re-check readiness.");
        const age = input.clock.nowMs() - Date.parse(report.checkedAt);
        if (age < 0) throw new PreflightAdmissionRefusal("stale", "Preflight evidence is dated in the future; re-check readiness.");
        if (age >= 60_000) throw new PreflightEvidenceExpiredError(report);
        return { state: "present", report };
      } catch (error) {
        if (error instanceof PreflightEvidenceExpiredError) return { state: "unavailable", code: "PREFLIGHT_EVIDENCE_EXPIRED",
          reason: error.message, lastCompleted: error.report };
        if (error instanceof PreflightAdmissionRefusal) return { state: "unavailable", reason: error.message,
          code: error instanceof PreflightEvidenceMissingError ? "PREFLIGHT_EVIDENCE_MISSING" : error.reason === "stale" ? "PREFLIGHT_EVIDENCE_STALE" : "PREFLIGHT_READ_FAILED",
          ...(previous === undefined ? {} : { lastCompleted: previous }) };
        throw error;
      }
    },
  };
}

export function createPreflightReportService(input: ReportOptions) {
  const replay = rerunReplay(input.clock);
  const { read, current, remember } = reportHistory(input);
  return Object.freeze({
    read,
    async execute(raw: unknown, signal: AbortSignal): Promise<Result> {
      const command = PreflightRerunCommandRequestSchema.parse(raw);
      return replay(command, async () => {
        const selection = command.target.selection;
        if (selection === undefined) {
          const scope = input.runtime.currentScope();
          if (scope.configFingerprint !== command.target.expectedConfigFingerprint) throw new PreflightAdmissionRefusal("scope-mismatch", "Preflight configuration changed.");
          return input.dashboard.execute(command, signal);
        }
        const scope = current(selection);
        if (scope.configFingerprint !== command.target.expectedConfigFingerprint || scope.descriptorFingerprint !== command.target.expectedDescriptorFingerprint) {
          throw new PreflightAdmissionRefusal("scope-mismatch", "Preflight configuration or descriptor changed.");
        }
        const report = await input.runtime.admission.prepare(scope, signal);
        if (canonicalJsonStringify(current(selection)) !== canonicalJsonStringify(scope)) throw new PreflightAdmissionRefusal("stale", "Settings changed during preflight; re-check readiness.");
        remember(selection, report);
        return PreflightRerunCommandResultWireSchema.parse({ state: "completed", commandId: command.commandId, report });
      });
    },
  });
}
