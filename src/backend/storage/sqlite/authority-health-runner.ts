import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import type { Clock } from "../../../rules/time/clock.js";
import { systemClock } from "../../../rules/time/clock.js";
import type { PreflightRunner, PreflightRunnerContext } from "../../../models/preflight/preflight.js";
import { PreflightObservationSchema } from "../../../models/preflight/preflight.js";
import { PreflightCheckIdSchema } from "../../../models/preflight/preflight-contract.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { PreflightObservationChangedError } from "../../../rules/preflight/preflight-admission.js";
import { AuthorityDatabase } from "./authority-database.js";
import {
  doctorAuthorityStorage,
  inspectCredentialPresence,
  StorageDoctorObservationChangedError,
  StorageDoctorOptionsSchema,
  type StorageReadinessReport,
} from "./storage-doctor.js";

import type { AuthorityImageOwner } from "./readonly-authority-snapshot.js";

type DoctorOptions = ReturnType<typeof StorageDoctorOptionsSchema.parse>;
/** One readiness pass per owner and store revision: every preflight scope shares it until the store, its file or its preserved suspects change. */
const readinessPasses = new WeakMap<AuthorityDatabase, { key: string; pass: Promise<StorageReadinessReport> }>();

function fileKey(path: string): string {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats === undefined ? "missing" : `${String(stats.dev)}:${String(stats.ino)}:${String(stats.size)}:${String(stats.mtimeNs)}:${String(stats.ctimeNs)}`;
}

function readinessKey(owner: AuthorityDatabase, options: DoctorOptions): string {
  const suspects = join(options.stateRoot, "backups", "suspects");
  const entries = fileKey(suspects) === "missing" ? [] : readdirSync(suspects).sort().map(name => `${name}=${fileKey(join(suspects, name))}`);
  return JSON.stringify([owner.changeKey(), options, fileKey(options.authorityPath), fileKey(suspects), entries]);
}

async function sharedReadinessPass(owner: AuthorityDatabase, options: DoctorOptions, pass: () => Promise<StorageReadinessReport>): Promise<StorageReadinessReport> {
  const key = readinessKey(owner, options);
  const cached = readinessPasses.get(owner);
  if (cached?.key === key) return cached.pass;
  const entry = { key, pass: pass() };
  readinessPasses.set(owner, entry);
  try {
    const report = await entry.pass;
    // A store that moved during the pass leaves no reusable answer.
    if (readinessPasses.get(owner) === entry && readinessKey(owner, options) !== key) readinessPasses.delete(owner);
    return report;
  } catch (error) {
    if (readinessPasses.get(owner) === entry) readinessPasses.delete(owner);
    throw error;
  }
}

export class AuthorityHealthPreflightRunner implements PreflightRunner {
  readonly check = PreflightCheckIdSchema.parse("authority.health");
  readonly kind = "io" as const;
  #options: DoctorOptions;
  #clock: Clock;
  #admission: RuntimeAdmission;
  #credentials: CredentialStore | undefined;
  #owner: AuthorityImageOwner | undefined;

  constructor(admission: RuntimeAdmission, input: unknown, clock: Clock = systemClock, credentials?: CredentialStore, owner?: AuthorityImageOwner) {
    this.#admission = admission;
    this.#credentials = credentials;
    this.#owner = owner;
    this.#options = StorageDoctorOptionsSchema.parse(input);
    this.#clock = clock;
  }

  async #readiness(): Promise<StorageReadinessReport> {
    const pass = () => doctorAuthorityStorage(this.#admission, this.#options, this.#clock, this.#credentials, this.#owner, true);
    if (!(this.#owner instanceof AuthorityDatabase)) return pass();
    const report = await sharedReadinessPass(this.#owner, this.#options, pass);
    // Credentials live outside the store, so their presence is read on every pass.
    return { ...report, protectedSettings: inspectCredentialPresence(this.#admission, this.#options.stateRoot, this.#credentials) };
  }

  async run(context: PreflightRunnerContext) {
    let report: StorageReadinessReport;
    try {
      if (context.signal.aborted) throw new Error("authority.health preflight was aborted before inspection");
      report = await this.#readiness();
      if (context.signal.aborted) throw new Error("authority.health preflight was aborted during inspection");
    } catch (error) {
      if (error instanceof StorageDoctorObservationChangedError) throw new PreflightObservationChangedError({ cause: error });
      throw error;
    }
    const protectedSummary = report.protectedSettings.state === "available"
      ? report.protectedSettings.entries.map(({ name, present }) => `${name}=${present ? "present" : "absent"}`).join(", ")
      : report.protectedSettings.cause.summary;
    const latestUpgrade = report.authorityUpgrades.state === "available" ? report.authorityUpgrades.phases.at(-1) : undefined;
    const upgradeSummary = latestUpgrade === undefined
      ? `authority upgrade journal ${report.authorityUpgrades.state}`
      : `authority upgrade phase ${latestUpgrade.phase}`;

    // Both journal phases are settled states, so a readable, non-empty journal is enough.
    if (report.authority.state === "healthy"
      && report.spanAuthority.state === "reconciled"
      && report.protectedSettings.state === "available" && report.authorityUpgrades.state === "available") {
      return PreflightObservationSchema.parse({
        check: this.check,
        state: "healthy",
        summary: `authority schema ${String(report.authority.inspection.schemaVersion)} `
          + `and ${String(report.spanAuthority.streamRunCount)} span run(s) are reconciled`
          + ` (${String(report.spanAuthority.deleted.length)} deleted); ${protectedSummary}; ${upgradeSummary}`,
      });
    }
    const authorityState = report.authority.state === "healthy"
      ? "authority database inspection passed"
      : `authority database is degraded (${report.authority.cause.code})`;
    const spanState = report.spanAuthority.state === "unavailable"
      ? `unavailable (${report.spanAuthority.cause.code})`
      : report.spanAuthority.state;
    return PreflightObservationSchema.parse({
      check: this.check,
      state: "unhealthy",
      summary: `${authorityState}; span authority is ${spanState}; ${protectedSummary}; ${upgradeSummary}`,
      impact: "authority mutations remain blocked until storage health and exact span authority reconcile",
    });
  }
}
