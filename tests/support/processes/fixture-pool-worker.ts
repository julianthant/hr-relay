import { workStudyJourneyDrivers } from "../fixtures/work-study-drivers.js";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureSelectedProfileStorage } from "../../../src/backend/profiles/profile-runtime.js";
import { composeWorkerRuntime } from "../../../src/backend/app/composition/worker-compose.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { WorkerParentMessageSchema } from "../../../src/backend/runtime/workers/worker-messages.js";
import { acquireSharedRuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { WorkerRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { sctDriver } from "../fixtures/salary-cost-transfer/driver.js";
import { SearchPersonOrg } from "../../../src/models/systems/ucpath/search-person-org.js";
import { TaskError } from "../../../src/workflow-kit/errors.js";
import { PositiveIntSchema } from "../../../src/rules/identity/ids.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { payRuleJourneyDriver } from "../fixtures/kronos-pay-rule-journey.js";
import { healthyRuntimePreflightRunners } from "../fixtures/preflight-seams.js";
import { createOnbaseDriver } from "../../../src/backend/systems/onbase/driver/interpreter.js";
import { fakeOnbasePage } from "../helpers/browser/fake-onbase-page.js";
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

function filingSession() {
  const path = join(barrier, "saved-page.pdf");
  const saved = existsSync(path) ? [{ id: "900001", eid: "10800001", bytes: readFileSync(path) }] : [];
  const browser = fakeOnbasePage({ saved });
  const driver = createOnbaseDriver(() => undefined, browser.page, systemClock);
  return { ...driver, async commitImport(...args: Parameters<typeof driver.commitImport>) {
    const proof = await driver.commitImport(...args);
    const page = browser.saved.at(-1);
    if (!page) throw new Error("Missing synthetic import");
    writeFileSync(path, page.bytes, { flag: "wx" });
    return proof;
  } };
}

const controller = new AbortController();
const lock = await WorkerRuntimeLifetimeLock.receive(PositiveIntSchema.parse(Number(portRaw)), () => { controller.abort(new Error("fixture-parent-disconnected")); });
try {
  const machine = acquireSharedRuntimeAdmission(lock.workspace, lock);
  const selected = captureSelectedProfileStorage(machine), profile = machine.profiles.admitProfile(selected.profileId);
  const database = AuthorityDatabase.open(profile, { path: selected.authorityPath, busyTimeoutMs: 5000, migrationOwner: "fixture-pool-worker" },
    { clock: systemClock, credentials: createCredentialStore({ admission: profile, stateRoot: profile.stateRoot }) });
  try {
    const failing = () => existsSync(join(barrier, "fail-ucpath"));
    const ucpath = () => {
      if (args[0] === "salary-cost-transfer" && barrier !== "-") return sctDriver({ wrongRecord: failing() }).driver;
      if (args[0] === "emergency-contact" && barrier !== "-") return contactJourneyDriver(barrier);
      const earlierWriteIntentId = failing() ? readFileSync(join(barrier, "fail-ucpath"), "utf8") : "";
      if (earlierWriteIntentId) throw new TaskError(SearchPersonOrg.id, "EARLIER_SAVE_UNRESOLVED", "An earlier save is unresolved.", { earlierWriteIntentId });
      const driver = healthyUcpathDriver();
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
    const compensation = args[0] === "comp-update" && barrier !== "-"
      ? (await import("../fixtures/comp-update/journey.js")).compensationJourney(held, () => mark("submitted-compensation"))
      : undefined;
    const sessions = compensation?.sessions ?? (args[0] === "separations"
      ? sessionFactoryHarness({ kuali: () => createSeparationsSessionDrivers(systemClock).kualiDriver(), ucpath: separationsUcpath })
      : args[0] === "work-study" ? sessionFactoryHarness(workStudyJourneyDrivers(failing()))
      : args[0] === "onboarding" ? onboardingJourneySessions(systemClock)
      : args[0] === "onbase-import" ? sessionFactoryHarness({ onbase: filingSession, ucpath, crm: healthyCrmDriver })
      : args[0] === "kronos-pay-rule" ? sessionFactoryHarness({ "new-kronos": () => payRuleJourneyDriver(barrier) })
      : sessionFactoryHarness({ ucpath, crm: () => healthyCrmDriver() }));
    const report = await composeWorkerRuntime({ ...(compensation && { executionRegistry: compensation.executionRegistry }),
      lifetimeLock: lock, stopSignal: controller.signal, admission: machine, repoRoot: lock.workspace, isolation: rebuildRuntimeIsolation,
      env: {}, args, ids: { uuid: randomUUID }, preflightRunnerFactory: healthyRuntimePreflightRunners,
      createSessionFactory: () => journeySessionFactory(barrier, sessions.factory), duoCeremony: duoCeremonyGatesOver(database, systemClock) });
    if (report.closure === "unproved") process.exitCode = 1;
  } finally { database.close(); profile.release(); machine.release(); }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
}
process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
