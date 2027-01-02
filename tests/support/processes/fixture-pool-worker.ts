import { oathSessions } from "../helpers/backend/oath-signature-world.js";
import { createServicenowDriver } from "../../../src/backend/systems/servicenow/driver/interpreter.js";
import { inquiryPage } from "../fixtures/servicenow-page.js";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureSelectedProfileStorage } from "../../../src/backend/profiles/profile-runtime.js";
import { composeWorkerRuntime } from "../../../src/backend/app/composition/worker-compose.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { WorkerParentMessageSchema } from "../../../src/backend/runtime/workers/worker-messages.js";
import { acquireSharedRuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { WorkerRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { SearchPersonOrg } from "../../../src/models/systems/ucpath/search-person-org.js";
import { TaskError } from "../../../src/workflow-kit/errors.js";
import { createDeterministicI9Driver } from "../../../src/backend/systems/i9/driver/fake.js";
import { EidSchema, PositiveIntSchema } from "../../../src/rules/identity/ids.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { crmJourneyDriver } from "../fixtures/crm-doc-download.js";
import { healthyRuntimePreflightRunners } from "../fixtures/preflight-seams.js";
import { contactJourneyDriver } from "../helpers/backend/contact-journey.js";
import { journeySessionFactory } from "../helpers/backend/journey-worker-controls.js";
import { duoCeremonyGatesOver } from "../helpers/duo-ceremony-fixtures.js";
import { healthyCrmDriver, healthyUcpathDriver, sessionFactoryHarness } from "../helpers/phase1f-executor-harness.js";
import { onboardingJourneySessions } from "../helpers/onboarding-journey-sessions.js";
import { journeySeparationsUcpath } from "../helpers/separations-journey-ucpath.js";
import { createSeparationsSessionDrivers } from "../helpers/separations-session-drivers.js";
const [portRaw, barrier, subcommand, ...args] = process.argv.slice(2);
if (portRaw === undefined || barrier === undefined || subcommand !== "worker") {
  throw new Error(`fixture-pool-worker refused argv ${JSON.stringify(process.argv.slice(2))}; expected <runtime-port> <barrier|-> worker <workflow-id> ...`);
}
const mark = (name: string): void => { if (barrier !== "-") writeFileSync(join(barrier, `${name}-${String(process.pid)}`), ""); };
const held = async (): Promise<void> => {
  mark("entered");
  const release = join(barrier, "release");
  await new Promise<void>(resolve => {
    const observer = watch(barrier, () => { if (existsSync(release)) { observer.close(); resolve(); } });
    if (existsSync(release)) { observer.close(); resolve(); }
  });
};
process.on("message", (raw: unknown) => {
  const message = WorkerParentMessageSchema.safeParse(raw);
  if (message.success && message.data.kind === "worker-stop") mark(`stop-${message.data.reason}`);
});
process.on("exit", code => { mark(`exit-${String(code)}`); });

const controller = new AbortController();
const lock = await WorkerRuntimeLifetimeLock.receive(PositiveIntSchema.parse(Number(portRaw)), () => { controller.abort(new Error("fixture-parent-disconnected")); });
try {
  const machine = acquireSharedRuntimeAdmission(lock.workspace, lock);
  const selected = captureSelectedProfileStorage(machine), profile = machine.profiles.admitProfile(selected.profileId);
  const database = AuthorityDatabase.open(profile, { path: selected.authorityPath, busyTimeoutMs: 5000, migrationOwner: "fixture-pool-worker" },
    { clock: systemClock, credentials: createCredentialStore({ admission: profile, stateRoot: profile.stateRoot }) });
  try {
    const conflict = () => existsSync(join(barrier, "i9-conflict"));
    const failing = () => existsSync(join(barrier, "fail-ucpath"));
    const ucpath = () => {
      if (args[0] === "emergency-contact" && barrier !== "-") return contactJourneyDriver(barrier);
      const earlierWriteIntentId = failing() ? readFileSync(join(barrier, "fail-ucpath"), "utf8") : "";
      if (earlierWriteIntentId) throw new TaskError(SearchPersonOrg.id, "EARLIER_SAVE_UNRESOLVED", "An earlier save is unresolved.", { earlierWriteIntentId });
      const driver = healthyUcpathDriver();
      if (args[0] === "i9-check-start" && barrier !== "-") return { ...driver,
        async searchPersonMatch(input: Parameters<typeof driver.searchPersonMatch>[0]) {
          const { firstName, lastName } = input;
          appendFileSync(join(barrier, "i9-searches"), firstName + "\n");
          if (firstName === "Blair" && failing()) throw new Error("UCPath unavailable");
          const emplId = EidSchema.parse(firstName === "Avery" && !conflict() ? "10000001" : "10000002");
          const confirmed = [{ name: `${lastName}, ${firstName}`, emplId }];
          return { hits: confirmed, confirmed, dropped: [] };
        },
      };
      return barrier === "-" ? driver : { ...driver, async searchPersonOrg(input: Parameters<typeof driver.searchPersonOrg>[0]) {
        await held();
        if (failing()) throw Object.assign(new Error("Timeout 30000ms exceeded."), { name: "TimeoutError" });
        return driver.searchPersonOrg(input);
      } };
    };
    const separationsUcpath = () => {
      const driver = journeySeparationsUcpath(barrier, systemClock);
      return { ...driver, async scanTerminationTransactions(input: Parameters<typeof driver.scanTerminationTransactions>[0]) {
        if (barrier !== "-" && input.transactionId !== undefined && !existsSync(join(barrier, "release"))) {
          await held();
          if (failing()) throw new Error("Synthetic transaction check failed");
        }
        return driver.scanTerminationTransactions(input);
      }, readJobSummary: async (input: Parameters<typeof driver.readJobSummary>[0]) => failing()
        ? { state: "employee-not-found" as const, emplId: input.emplId, observedMarker: "No matching values were found." }
        : driver.readJobSummary(input) };
    };
    const oath = () => oathSessions([], {
      failRead: existsSync(join(barrier, "fail-signer")),
      servicenow: () => {
        const { page } = inquiryPage(undefined, () => {
          writeFileSync(join(barrier, `inquiry-click-${randomUUID()}`), "");
          if (existsSync(join(barrier, "lose-inquiry"))) throw new Error("Lost ServiceNow reply");
        });
        return createServicenowDriver(page, systemClock, () => undefined);
      },
    }, { now: () => systemClock.now().toISOString(), beforeSave: () => undefined });
    const sessions = args[0] === "oath-upload" || args[0] === "oath-signature" ? oath() : args[0] === "separations"
      ? sessionFactoryHarness({ kuali: () => createSeparationsSessionDrivers(systemClock).kualiDriver(), ucpath: separationsUcpath })
      : args[0] === "onboarding" ? onboardingJourneySessions(systemClock, barrier)
      : sessionFactoryHarness({ ucpath, crm: args[0] === "crm-doc-download" ? crmJourneyDriver : () => healthyCrmDriver(),
        ...(args[0] === "i9-check-start" ? { i9: () => ({ ...createDeterministicI9Driver({
          lookup: { i9Status: "not-found", signerName: "" }, now: systemClock.now().toISOString(),
        }), ...(conflict() ? { async readSection2Signer(): Promise<never> { throw new Error("Signer unavailable"); } } : {}) }) } : {}) });
    const report = await composeWorkerRuntime({ lifetimeLock: lock, stopSignal: controller.signal, admission: machine, repoRoot: lock.workspace, isolation: rebuildRuntimeIsolation,
      env: {}, args, ids: { uuid: randomUUID }, preflightRunnerFactory: healthyRuntimePreflightRunners,
      createSessionFactory: () => journeySessionFactory(barrier, sessions.factory), duoCeremony: duoCeremonyGatesOver(database, systemClock) });
    if (report.closure === "unproved") process.exitCode = 1;
  } finally { database.close(); profile.release(); machine.release(); }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
}
process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
