import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { isDirectExecution } from "./scope-files.js";

const WINDOWS_SETUP = "tests/scripts/build/windows-package.windows-native.integration.test.ts";

export const NATIVE_FILES: readonly string[] = [
  "tests/electron/forced-stop.integration.test.ts",
  "tests/electron/main.integration.test.ts",
  "tests/workflows/emergency-contact/workflow.member-retry.crash.integration.test.ts",
  "tests/backend/app/composition/dashboard/profile-session-routes.duo-reenrol.macos-native.integration.test.ts",
  "tests/backend/app/composition/dashboard/profile-session-routes.restart.integration.test.ts",
  "tests/backend/app/composition/storage-compose.predecessor-logout.integration.test.ts",
  "tests/backend/storage/maintenance/evidence-schema-upgrade.integration.test.ts",
  "tests/backend/storage/maintenance/evidence-schema-upgrade.retired-generation.integration.test.ts",
  "tests/backend/storage/maintenance/protected-settings-upgrade.integration.test.ts",
  "tests/electron/backend-launch.windows-native.integration.test.ts",
  "tests/backend/runtime/windows-job.windows-native.integration.test.ts",
  "tests/backend/runs/commands/ordinary-path-validator.windows-native.integration.test.ts",
  "tests/scripts/build/windows-browser.windows-native.integration.test.ts",
  "tests/electron/forced-stop.windows-native.integration.test.ts",
  WINDOWS_SETUP,
  "tests/scripts/build/windows-runtime.windows-native.integration.test.ts",
  "tests/scripts/dev/relay.windows-native.integration.test.ts",
  "tests/scripts/profiles/headless-copy-signin.windows-native.integration.test.ts",
  "tests/backend/storage/maintenance/custody-availability.windows-native.integration.test.ts",
  "tests/backend/storage/maintenance/process-closure.windows-native.integration.test.ts",
  "tests/backend/storage/maintenance/windows-root-custody.windows-native.integration.test.ts",
  "tests/backend/storage/private-path.windows-native.integration.test.ts",
  "tests/backend/storage/private-path.macos-native.integration.test.ts",
  "tests/backend/storage/windows-private-path.windows-native.integration.test.ts",
  "tests/backend/storage/sqlite/profile-local-databases.windows-native.integration.test.ts",
  "tests/backend/storage/maintenance/account-deletion.integration.test.ts",
  "tests/backend/storage/maintenance/account-deletion.login-free.integration.test.ts",
  "tests/backend/app/composition/storage-compose.clean-shutdown.integration.test.ts",
  "tests/backend/app/composition/storage-compose.startup-repair.integration.test.ts",
  "tests/backend/app/composition/worker/artifact-output.integration.test.ts",
  "tests/backend/app/composition/dashboard/compose.startup-upgrade.integration.test.ts",
  "tests/backend/app/composition/profile-credential-inventory.integration.test.ts",
  "tests/backend/app/composition/storage-compose.integration.test.ts",
  "tests/backend/profiles/profile-session.incomplete-publication.integration.test.ts",
  "tests/backend/profiles/profile-session.credential-migration.integration.test.ts",
  "tests/backend/profiles/profile-session.onboarding-native-recovery.integration.test.ts",
  "tests/backend/runs/lifecycle/run-record-service.storage-restore-drill.integration.test.ts",
  "tests/backend/storage/admission/admission.assistant-populated-schema7.integration.test.ts",
  "tests/backend/storage/admission/admission.profile-upgrade.integration.test.ts",
  "tests/backend/storage/admission/bootstrap-admission.flat-start-clean.integration.test.ts",
  "tests/backend/storage/admission/bootstrap-admission.integration.test.ts",
  "tests/backend/storage/admission/installation.logical-publication.integration.test.ts",
  "tests/backend/storage/admission/lifetime-lock.handle-proof.integration.test.ts",
  "tests/backend/storage/configuration/chatgpt-credential-repository.maintenance.integration.test.ts",
  "tests/backend/storage/configuration/credential-key-custody.integration.test.ts",
  "tests/backend/storage/configuration/credential-store.storage-restore-drill.integration.test.ts",
  "tests/backend/storage/admission/process-identity.integration.test.ts",
  "tests/backend/storage/maintenance/existing-data-backup.flat-storage.integration.test.ts",
  "tests/backend/storage/maintenance/profile-inventory.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.machine-control-disposition.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.ready-bound.custody.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.ready-bound.schema-matrix.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.ready-bound.workbook-schema-18.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.ready-bound.workbook-schema-24.integration.test.ts",
  "tests/backend/storage/sqlite/authority-database.certificate-upgrade.integration.test.ts",
  "tests/backend/storage/sqlite/authority-database.incomplete-inventory.integration.test.ts",
  "tests/backend/storage/sqlite/authority-database.storage-restore-drill.integration.test.ts",
  "tests/backend/storage/sqlite/backup-inspection.integration.test.ts",
  "tests/backend/storage/sqlite/backup-service.test.ts",
  "tests/backend/storage/sqlite/migrations.assistant-numbering.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.native-baseline.integration.test.ts",
  "tests/backend/storage/sqlite/offline-restore.browser-inventory.integration.test.ts",
  "tests/backend/storage/sqlite/offline-restore.browser-root-predecessor.integration.test.ts",
  "tests/backend/storage/sqlite/offline-restore.invalidation-replay.integration.test.ts",
  "tests/backend/storage/sqlite/offline-restore.profile-continuity.integration.test.ts",
  "tests/backend/storage/sqlite/profile-local-databases.readonly-binding.integration.test.ts",
  "tests/backend/storage/sqlite/readonly-authority-snapshot.integration.test.ts",
  "tests/backend/app/composition/storage-compose.fixed-layout.integration.test.ts",
  "tests/backend/storage/maintenance/fixed-layout.test.ts",
  "tests/scripts/profiles/copy-signin.integration.test.ts",
  "tests/scripts/profiles/seed-copy.integration.test.ts",
];

export const SERIAL_FILES: readonly string[] = [
  "tests/backend/storage/maintenance/cancel-queued-runs.integration.test.ts",
  "tests/backend/storage/browser-roots.native.integration.test.ts",
  "tests/backend/runtime/browser/full-page-capture.headed.integration.test.ts",
  "tests/backend/runtime/browser/onboarding-duo-provider.integration.test.ts",
  "tests/backend/runtime/browser/onboarding-duo-provider.recovery.integration.test.ts",
  "tests/backend/transports/http/native-path-picker.windows-native.integration.test.ts",
];

export const SERIAL_STORAGE_FILES: readonly string[] = [
  "tests/backend/app/composition/dashboard/compose.startup-upgrade.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.machine-control-disposition.integration.test.ts",
  "tests/backend/storage/maintenance/profile-inventory.integration.test.ts",
  "tests/backend/storage/maintenance/evidence-schema-upgrade.integration.test.ts",
  "tests/scripts/profiles/copy-signin.integration.test.ts",
  "tests/scripts/profiles/seed-copy.integration.test.ts",
];

const linuxNativeBackendFiles: readonly string[] = [
  "tests/backend/app/composition/storage-compose.predecessor-logout.integration.test.ts",
  "tests/backend/storage/maintenance/protected-settings-upgrade.integration.test.ts",
  "tests/backend/app/composition/storage-compose.clean-shutdown.integration.test.ts",
  "tests/backend/app/composition/storage-compose.startup-repair.integration.test.ts",
  "tests/backend/app/composition/storage-compose.integration.test.ts",
  "tests/backend/profiles/profile-session.incomplete-publication.integration.test.ts",
  "tests/backend/profiles/profile-session.credential-migration.integration.test.ts",
  "tests/backend/runs/lifecycle/run-record-service.storage-restore-drill.integration.test.ts",
  "tests/backend/storage/admission/admission.assistant-populated-schema7.integration.test.ts",
  "tests/backend/storage/admission/admission.profile-upgrade.integration.test.ts",
  "tests/backend/storage/admission/installation.logical-publication.integration.test.ts",
  "tests/backend/storage/admission/lifetime-lock.handle-proof.integration.test.ts",
  "tests/backend/storage/configuration/chatgpt-credential-repository.maintenance.integration.test.ts",
  "tests/backend/storage/configuration/credential-key-custody.integration.test.ts",
  "tests/backend/storage/configuration/credential-store.storage-restore-drill.integration.test.ts",
  "tests/backend/storage/admission/process-identity.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.ready-bound.custody.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.ready-bound.schema-matrix.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.ready-bound.workbook-schema-18.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.ready-bound.workbook-schema-24.integration.test.ts",
  "tests/backend/storage/sqlite/authority-database.incomplete-inventory.integration.test.ts",
  "tests/backend/storage/sqlite/authority-database.storage-restore-drill.integration.test.ts",
  "tests/backend/storage/sqlite/backup-inspection.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.native-baseline.integration.test.ts",
  "tests/backend/storage/sqlite/profile-local-databases.readonly-binding.integration.test.ts",
  "tests/backend/storage/sqlite/readonly-authority-snapshot.integration.test.ts",
  "tests/backend/storage/maintenance/fixed-layout.test.ts",
];

export const LINUX_NATIVE_FILES: readonly string[] = [...linuxNativeBackendFiles, "tests/electron/forced-stop.integration.test.ts"];

const ciProjectSchema = z.enum(["unit", "integration", "architecture"]);
const ciRunnerSchema = z.enum(["ubuntu", "native", "serial", "storage", "windows", "windows-setup"]);
export type CiProject = z.infer<typeof ciProjectSchema>;
export type CiRunner = z.infer<typeof ciRunnerSchema>;
export type CiDurations = Readonly<Record<string, number>>;

const DURATIONS_PATH = "scripts/test/ci-durations.json";
const ciDurationsSchema = z.record(z.string().startsWith("tests/"), z.number().nonnegative());
const vitestListingSchema = z.array(z.strictObject({
  file: z.string().refine(file => isAbsolute(file) && !file.includes("\0")),
  projectName: z.string().min(1).optional(),
}));
const projectOf = (file: string): CiProject => file.endsWith(".integration.test.ts") ? "integration" : "unit";
const isSingleWorker = (file: string) => SERIAL_FILES.includes(file) || SERIAL_STORAGE_FILES.includes(file);

export function balance(files: readonly string[], jobs: number, weight: (file: string) => number): string[][] {
  const bins = Array.from({ length: jobs }, () => ({ load: 0, files: [] as string[] }));
  const ordered = [...files].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b));
  for (const file of ordered) {
    const bin = bins.reduce((least, next) => next.load < least.load ? next : least);
    bin.files.push(file);
    bin.load += weight(file);
  }
  return bins.map(bin => bin.files.sort());
}

function windowsFiles(listed: string[], native: string[], { project, jobs, runner }: {
  project: CiProject; jobs: number; runner: "windows" | "windows-setup";
}): string[] {
  if (project !== "integration" || jobs !== 1) throw new Error("Windows proofs require one integration job.");
  const files = listed.filter(file => file.endsWith(".windows-native.integration.test.ts"));
  for (const file of files) {
    if (!native.includes(file)) throw new Error(`No eligible Windows runner for ${file}`);
  }
  const selected = files.filter(file => runner === "windows-setup" ? file === WINDOWS_SETUP : file !== WINDOWS_SETUP);
  if (!selected.length) throw new Error("No Windows native proofs listed.");
  return selected;
}

type CiSlice = Readonly<{ job: number; jobs: number; durations: CiDurations }>;

export function selectCiFiles(listing: readonly string[], project: CiProject, runner: CiRunner, { job, jobs, durations }: CiSlice): string[] {
  if (!Number.isSafeInteger(job) || !Number.isSafeInteger(jobs) || job < 1 || job > jobs) {
    throw new Error(`Invalid CI slice: ${job}/${jobs}`);
  }
  const listed = listing.map(file => file.replaceAll("\\", "/"));
  const native = [...NATIVE_FILES, ...SERIAL_FILES];
  const missing = native.filter(file => projectOf(file) === project && !listed.includes(file));
  if (missing.length > 0) throw new Error(`CI file lists name files Vitest does not list: ${missing.join(", ")}`);
  if (runner === "windows" || runner === "windows-setup") return windowsFiles(listed, native, { project, jobs, runner });
  const known = Object.values(durations).filter(seconds => seconds > 0).sort((a, b) => a - b);
  const seconds = (file: string) => Math.max(0.1, durations[file] ?? known[Math.floor(known.length / 2)] ?? 1);
  if (runner === "ubuntu") return balance(listed.filter(file => !native.includes(file) || LINUX_NATIVE_FILES.includes(file)), jobs, seconds)[job - 1];
  const bin = balance(native, jobs, file => isSingleWorker(file) ? seconds(file) : seconds(file) / 2)[job - 1];
  const selected = runner === "serial" ? SERIAL_FILES : runner === "storage" ? SERIAL_STORAGE_FILES
    : NATIVE_FILES.filter(file => !SERIAL_STORAGE_FILES.includes(file));
  return bin.filter(file => projectOf(file) === project && selected.includes(file));
}

function readVitestListing(listing: string, root: string): string[] {
  try {
    return vitestListingSchema.parse(JSON.parse(readFileSync(listing, "utf8"))).map(({ file }) => {
      const path = relative(root, file).replaceAll("\\", "/");
      if (!path.startsWith("tests/")) throw new Error(`File outside tests/: ${file}`);
      return path;
    });
  } catch (cause) {
    throw new Error(`Invalid Vitest listing: ${listing}`, { cause });
  }
}

const vitestReportSchema = z.object({ testResults: z.array(z.object({
  name: z.string(), startTime: z.number().nonnegative(), endTime: z.number().nonnegative(),
})) });

export function durationsFromReports(reports: readonly unknown[]): Record<string, number> {
  const entries = reports.flatMap(report => vitestReportSchema.parse(report).testResults.map(({ name, startTime, endTime }) => {
    const normalized = name.replaceAll("\\", "/");
    const root = normalized.lastIndexOf("/tests/");
    if (root < 0 || endTime < startTime) throw new Error(`Invalid CI timing for ${normalized}`);
    return [normalized.slice(root + 1), Math.round((endTime - startTime) / 100) / 10] as const;
  }));
  const slowest = new Map<string, number>();
  for (const [file, seconds] of entries) slowest.set(file, Math.max(slowest.get(file) ?? seconds, seconds));
  return Object.fromEntries([...slowest].sort(([a], [b]) => a.localeCompare(b)));
}

function readDurations(path: string) {
  return ciDurationsSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

function mergeDurations(times: CiDurations, output: string) {
  const merged = { ...readDurations(DURATIONS_PATH), ...times };
  writeFileSync(output, JSON.stringify(Object.fromEntries(Object.entries(merged)
    .filter(([file]) => statSync(file, { throwIfNoEntry: false })?.isFile())
    .sort(([a], [b]) => a.localeCompare(b))), null, 2) + "\n");
}

if (isDirectExecution(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "compact-report") {
    const [file] = z.tuple([z.string().min(1)]).parse(args);
    const timings = vitestReportSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    const temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(timings) + "\n");
    renameSync(temp, file);
  } else if (command === "merge-times") {
    const [input, output] = z.tuple([z.string().min(1), z.string().min(1)]).parse(args);
    mergeDurations(readDurations(input), output);
  } else if (command === "durations") {
    const dir = args[0] ?? ".";
    const reports = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".json"))
      .map(file => JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown);
    mergeDurations(durationsFromReports(reports), DURATIONS_PATH);
  } else if (command === "select") {
    const [project, runner, listing, slice, ...checked] = z.tuple([ciProjectSchema, ciRunnerSchema, z.string().min(1), z.string()])
      .rest(z.string().startsWith("tests/architecture/").endsWith(".test.ts")).parse(args);
    if (!/^\d+\/\d+$/u.test(slice)) throw new Error(`Invalid CI slice: ${slice}`);
    const [job, jobs] = slice.split("/").map(Number);
    const listed = readVitestListing(listing, process.cwd());
    const durations = readDurations(DURATIONS_PATH);
    const missing = checked.find(file => !listed.includes(file));
    if (missing) throw new Error(`Checked guard missing from architecture listing: ${missing}`);
    const remaining = listed.filter(file => !checked.includes(file));
    const files = selectCiFiles(remaining, project, runner, { job, jobs, durations });
    process.stdout.write(files.map(file => file + "\0").join(""));
  } else {
    throw new Error(`Unknown CI file command: ${command}`);
  }
}
