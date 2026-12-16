import { z } from "zod";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import type { Clock } from "../time/clock.js";
import { ConfigSnapshotIdSchema, FingerprintSchema } from "../identity/ids.js";
import { PreflightReportWireSchema, RuntimeCapabilitySchema } from "../../models/preflight/preflight-contract.js";
import { createPreflightAuthority, preflightRunnerTimeout, type PreflightDeadlineScheduler, type PreflightRunner } from "../../models/preflight/preflight.js";
import { bindErrorOrigin } from "../../models/failures/error-origins.js";

export const PreflightAdmissionScopeSchema = z.strictObject({
  configSnapshotId: ConfigSnapshotIdSchema,
  configFingerprint: FingerprintSchema,
  descriptorFingerprint: FingerprintSchema,
  requestedCapabilities: z.array(RuntimeCapabilitySchema).min(1),
});
export type PreflightAdmissionScope = z.infer<typeof PreflightAdmissionScopeSchema>;
export type PreflightReport = z.infer<typeof PreflightReportWireSchema>;
export class PreflightAdmissionRefusal extends Error {
  readonly observationSummary: string | undefined;
  constructor(readonly reason: "unavailable" | "stale" | "blocked" | "scope-mismatch" | "observation-changed", message: string, options?: ErrorOptions & { observationSummary?: string }) {
    const timeout = preflightRunnerTimeout(options?.cause);
    super(timeout === undefined ? message : `${message} Timed out: ${timeout.check}.`, options);
    this.name = "PreflightAdmissionRefusal"; this.observationSummary = options?.observationSummary;
  }
}
export class PreflightObservationChangedError extends PreflightAdmissionRefusal {
  constructor(options?: ErrorOptions) {
    super("observation-changed", ERROR_CATALOG.PREFLIGHT_OBSERVATION_CHANGED.text, options);
    this.name = "PreflightObservationChangedError";
  }
}
bindErrorOrigin(PreflightObservationChangedError, "preflight-observation-changed");
export class PreflightEvidenceExpiredError extends PreflightAdmissionRefusal {
  constructor(readonly report: PreflightReport) {
    super("stale", ERROR_CATALOG.PREFLIGHT_EVIDENCE_EXPIRED.text); this.name = "PreflightEvidenceExpiredError";
  }
}
export class PreflightEvidenceMissingError extends PreflightAdmissionRefusal {
  constructor() {
    super("unavailable", "Preflight evidence is unavailable for this exact scope; re-check readiness."); this.name = "PreflightEvidenceMissingError";
  }
}
export interface PreflightAdmission {
  prepare(scope: PreflightAdmissionScope, signal: AbortSignal): Promise<PreflightReport>;
  assertReady(scope: PreflightAdmissionScope): void;
  read(scope: PreflightAdmissionScope): PreflightReport;
}

const SCOPE_CAPACITY = 256;

type ScopeEntries = Map<string, {
  report?: PreflightReport;
  completedAt?: number;
  observationIdentity?: string;
  pending: number;
  authority: ReturnType<typeof createPreflightAuthority>;
}>;

function reserveScope(entries: ScopeEntries, clock: Clock, freshnessMs: number) {
  if (entries.size < SCOPE_CAPACITY) return;
  const now = clock.monotonicMs();
  for (const [cachedKey, cached] of entries) {
    if (cached.pending === 0 && (cached.completedAt === undefined || now - cached.completedAt >= freshnessMs)) {
      entries.delete(cachedKey);
      break;
    }
  }
  if (entries.size >= SCOPE_CAPACITY) throw new PreflightAdmissionRefusal("unavailable", "Preflight scope capacity reached. Try again after earlier checks finish or expire.");
}

type AdmissionInput = Readonly<{
  clock: Clock;
  scheduler: PreflightDeadlineScheduler;
  runners(scope: PreflightAdmissionScope): readonly PreflightRunner[];
  validate(scope: PreflightAdmissionScope): void;
  observationIdentity?(scope: PreflightAdmissionScope): string;
  freshnessMs?: number;
}>;

const key = (scope: PreflightAdmissionScope): string => canonicalJsonStringify(PreflightAdmissionScopeSchema.parse(scope));

function readEvidence(input: AdmissionInput, entries: ScopeEntries, scope: PreflightAdmissionScope, freshnessMs: number) {
  input.validate(scope);
  const entry = entries.get(key(scope));
  if (entry === undefined || entry.pending > 0 || entry.report === undefined || entry.completedAt === undefined) {
    throw new PreflightEvidenceMissingError();
  }
  if (entry.observationIdentity !== input.observationIdentity?.(scope)) throw new PreflightAdmissionRefusal("stale", "Run prerequisites changed; re-check readiness.");
  const age = input.clock.monotonicMs() - entry.completedAt;
  if (age < 0) throw new PreflightAdmissionRefusal("stale", "Preflight evidence is dated in the future; re-check readiness.");
  if (age >= freshnessMs) throw new PreflightEvidenceExpiredError(entry.report);
  return PreflightReportWireSchema.parse(entry.report);
}

export function createPreflightAdmission(input: AdmissionInput): PreflightAdmission {
  const freshnessMs = z.number().positive().parse(input.freshnessMs ?? 60_000);
  const entries: ScopeEntries = new Map();
  const read = (scope: PreflightAdmissionScope) => readEvidence(input, entries, scope, freshnessMs);
  return Object.freeze({
    async prepare(scope: PreflightAdmissionScope, signal: AbortSignal): Promise<PreflightReport> {
      input.validate(scope);
      const scopeKey = key(scope);
      let entry = entries.get(scopeKey);
      if (entry === undefined) {
        reserveScope(entries, input.clock, freshnessMs);
        entry = { pending: 0, authority: createPreflightAuthority({ ...scope, runners: input.runners(scope), clock: input.clock, scheduler: input.scheduler }) };
        entries.set(scopeKey, entry);
      }
      const observationIdentity = input.observationIdentity?.(scope);
      entry.pending += 1;
      delete entry.report; delete entry.completedAt;
      try {
        const report = await entry.authority.refresh(signal);
        input.validate(scope);
        if (input.observationIdentity?.(scope) !== observationIdentity) throw new PreflightAdmissionRefusal("stale", "Run prerequisites changed during preflight; re-check readiness.");
        entry.observationIdentity = observationIdentity;
        entry.report = report;
        entry.completedAt = input.clock.monotonicMs();
        return PreflightReportWireSchema.parse(report);
      } catch (error) {
        delete entry.report; delete entry.completedAt;
        if (error instanceof PreflightAdmissionRefusal) throw error;
        throw new PreflightAdmissionRefusal("unavailable", "Preflight detectors could not verify readiness.", { cause: error });
      } finally { entry.pending -= 1; }
    },
    read,
    assertReady(scope: PreflightAdmissionScope): void {
      const report = read(scope);
      const blocked = report.results.filter(result => result.status === "fail");
      if (blocked.length > 0) throw new PreflightAdmissionRefusal("blocked", `Preflight blocks this scope: ${blocked.map(result => result.check).join(", ")}.`,
        { observationSummary: blocked.map(result => `${result.check}: ${result.summary}`).join("; ").slice(0, 4096) });
    },
  });
}
