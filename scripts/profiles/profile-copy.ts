import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { RuntimeAlreadyRunningError, acquireRuntimeLifetimeLock, type RuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { hasUnprovedSourceClosure } from "../../src/backend/storage/source-closure.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { RUNTIME_PROFILE_ENV, windowsJobEnvironment } from "../../src/models/config/secrets.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { currentApplicationDataHostFacts, overlapsBranchProfiles } from "../../src/backend/app/config/launch-workspace.js";
import { npmCommand } from "../ci/npm-command.js";
import { checkedLocalAppData, ownedNodeArgs } from "../dev/windows-launch.js";
import { runBranchCopy } from "./branch-copy.js";
import { BRANCH_READING_LAUNCHER, recordCheckoutBranch } from "../dev/checkout-profile.js";

const CopyProfileSchema = z.enum(["staging", "development"]);
type CopyProfile = z.infer<typeof CopyProfileSchema>;

class ProfileCopyRefusedError extends Error {
  constructor(code: string, detail: string) { super(`${code}: ${detail}`); this.name = "ProfileCopyRefusedError"; }
}

interface ImportOptions {
  readonly sourceWorkspace: string;
  readonly targetWorkspace: string;
  readonly sourceProfile: string;
}

function reconcileLogs(open: typeof import("../../src/backend/storage/sqlite/profile-local-databases.js").openLogDatabases, stateRoot: string) {
  const logs = open(join(stateRoot, "state.db"), stateRoot);
  try { logs.reconcile(); } finally { logs.close(); }
}

function assertDestination(targetWorkspace: string, sourceWorkspace: string, production: string, lock: RuntimeLifetimeLock) {
  const offset = relative(production, targetWorkspace);
  if (overlapsBranchProfiles(targetWorkspace, currentApplicationDataHostFacts())
    || lock.port === runtimeProfiles.production.lockPort || targetWorkspace === sourceWorkspace
    || !isAbsolute(offset) && offset.split(sep)[0] !== ".."
    || existsSync(targetWorkspace) && realpathSync(targetWorkspace) !== targetWorkspace) {
    throw new ProfileCopyRefusedError("destination-not-isolated", "Use the copy's dedicated data folder and lifetime lock.");
  }
  if (!existsSync(join(targetWorkspace, ".tracker", "control", "installation.json"))) {
    throw new ProfileCopyRefusedError("destination-workspace-required", "Start the copy, open its dashboard, stop it, then rerun.");
  }
}

export async function importProfileLibrary(options: ImportOptions, lock: RuntimeLifetimeLock) {
  const { targetWorkspace, sourceWorkspace } = options;
  const sourceProfile = z.uuid().parse(options.sourceProfile);
  const { applicationDataWorkspace, rebuildRuntimeIsolation } = await import("../../src/backend/app/config/runtime-isolation.js");
  const production = applicationDataWorkspace(undefined, "production");
  assertDestination(targetWorkspace, sourceWorkspace, production, lock);
  const { importIsolatedProfileData, parseIsolatedImportBackupManifest } = await import("../../src/backend/storage/maintenance/isolated-library-import.js");
  const directory = join(sourceWorkspace, rebuildRuntimeIsolation.stateRoot, "profiles", sourceProfile, "backups", "authority");
  const { backupCounts } = await import("../../src/backend/storage/sqlite/backup-manifests.js");
  const backups = (existsSync(directory) ? readdirSync(directory) : [])
    .filter(name => name.endsWith(".sqlite.manifest.json") && backupCounts(join(directory, name)))
    .map(name => ({ name, manifest: parseIsolatedImportBackupManifest(join(directory, name)) }))
    .sort((a, b) => Date.parse(b.manifest.createdAt) - Date.parse(a.manifest.createdAt)
      || b.manifest.authorityGeneration - a.manifest.authorityGeneration || b.name.localeCompare(a.name));
  const newest = backups[0];
  if (newest === undefined) throw new ProfileCopyRefusedError("source-backup-missing", "Let the chosen production profile take an in-session backup, then rerun.");
  const binding = { installationId: newest.manifest.installationId, profileId: sourceProfile };
  if (newest.manifest.profileId !== sourceProfile || newest.name !== `${newest.manifest.backupFileName}.manifest.json`) {
    throw new ProfileCopyRefusedError("source-backup-mismatch", "The newest backup does not match the chosen production profile.");
  }

  const [{ acquireEntrypointAdmission }, { createCredentialStore }, { AuthorityDatabase }, { openLogDatabases }] = await Promise.all([
    import("../../src/backend/storage/admission/bootstrap-admission.js"),
    import("../../src/backend/storage/configuration/credential-store.js"),
    import("../../src/backend/storage/sqlite/authority-database.js"),
    import("../../src/backend/storage/sqlite/profile-local-databases.js"),
  ]);
  const machine = acquireEntrypointAdmission(targetWorkspace, "exclusive", lock);
  try {
    const { activeProfileId } = machine.readProfileRegistry();
    if (activeProfileId === null) throw new ProfileCopyRefusedError("destination-workspace-required", "Open the isolated dashboard, then stop it before importing.");
    const admission = machine.profiles.admitProfile(activeProfileId);
    try {
      const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
      const database = AuthorityDatabase.open(admission, {
        path: join(admission.stateRoot, "state.db"), busyTimeoutMs: 5000, migrationOwner: "isolated-library-import",
      }, { clock: systemClock, credentials });
      try {
        const report = await importIsolatedProfileData(admission, database, {
          source: { manifestPath: join(directory, newest.name), binding }, destination: admission.profileBinding,
        });
        reconcileLogs(openLogDatabases, admission.stateRoot);
        return report;
      } finally { database.close(); }
    } finally { admission.release(); }
  } finally { machine.release(); }
}

export type Git = (args: readonly string[]) => string;
const gitIn = (directory: string): Git => args => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" }).trim();

export function resolveSourceRef(profile: CopyProfile, git: Git): string {
  git(["fetch", "--prune", "origin"]);
  return `origin/${profile}`;
}

function syncWorktree(path: string, sha: string, mainGit: Git, gitFor: (directory: string) => Git): void {
  const copy = gitFor(path), gitFile = join(path, ".git");
  if (existsSync(path) && realpathSync(path) !== path) {
    throw new ProfileCopyRefusedError("worktree-unowned", "The copy path must not resolve through a symlink.");
  }
  if (existsSync(gitFile)) {
    if (!lstatSync(gitFile).isFile()
      || copy(["rev-parse", "--path-format=absolute", "--git-common-dir"]) !== mainGit(["rev-parse", "--path-format=absolute", "--git-common-dir"])
      || copy(["branch", "--show-current"]) !== "") {
      throw new ProfileCopyRefusedError("worktree-unowned", "The copy path must be this repository's detached worktree.");
    }
    if (copy(["status", "--porcelain"]) !== "") throw new ProfileCopyRefusedError("worktree-dirty", "Preserve the copy's local changes before updating.");
    copy(["checkout", "--detach", sha]);
  } else {
    mainGit(["worktree", "add", "--detach", path, sha]);
  }
  if (copy(["rev-parse", "HEAD"]) !== sha) throw new ProfileCopyRefusedError("worktree-sha-mismatch", "The copy did not check out the selected commit.");
}

interface ProfileCopyOptions {
  readonly profile: CopyProfile;
  readonly repository: string;
  readonly copyPath: string;
  readonly sourceWorkspace: string;
  readonly targetWorkspace: string;
  readonly sourceProfile?: string;
  readonly git?: Git;
  readonly gitFor?: (directory: string) => Git;
  readonly acquire?: typeof acquireRuntimeLifetimeLock;
  readonly install?: (directory: string) => void;
}

function requireBranchLauncher(ref: string, sha: string, git: Git): void {
  try { git(["cat-file", "-e", `${sha}:${BRANCH_READING_LAUNCHER}`]); }
  catch {
    throw new ProfileCopyRefusedError("branch-launcher-missing", `${ref} must contain the branch-reading launcher ${BRANCH_READING_LAUNCHER} before it can be used as an isolated copy.`);
  }
}

export async function runProfileCopy(options: ProfileCopyOptions): Promise<string> {
  const { profile, sourceProfile } = options, ports = runtimeProfiles[profile];
  let lock: RuntimeLifetimeLock;
  try { lock = await (options.acquire ?? acquireRuntimeLifetimeLock)(ports.lockPort); }
  catch (error) {
    if (error instanceof RuntimeAlreadyRunningError) throw new ProfileCopyRefusedError("profile-running", `Stop the ${profile} dashboard or wait for the other update to finish.`);
    throw error;
  }
  let retain = false;
  try {
    if (realpathSync(options.repository) === options.copyPath) {
      throw new ProfileCopyRefusedError("worktree-in-use", "Run this command from a different Relay checkout.");
    }
    const git = options.git ?? gitIn(options.repository);
    const ref = resolveSourceRef(profile, git);
    const sha = git(["rev-parse", "--verify", `${ref}^{commit}`]);
    requireBranchLauncher(ref, sha, git);
    const copyGit = options.gitFor ?? gitIn;
    syncWorktree(options.copyPath, sha, git, copyGit);
    recordCheckoutBranch(copyGit(options.copyPath), profile);
    const install = options.install ?? (directory => {
      const { command, args } = npmCommand(["ci"]);
      const options = process.platform === "win32" ? { env: windowsJobEnvironment() } : {};
      execFileSync(command, ownedNodeArgs(args), { cwd: directory, stdio: "inherit", ...options });
    });
    install(options.copyPath);
    const imported = sourceProfile === undefined ? undefined : await importProfileLibrary({ ...options, sourceProfile }, lock);
    return [
      `profile: ${profile}`,
      `source: ${ref} @ ${sha} in ${options.copyPath}`,
      `ports: backend ${String(ports.backendPort)}, frontend ${String(ports.frontendPort)}, lock ${String(ports.lockPort)}`,
      `data: ${options.targetWorkspace}`,
      imported === undefined ? "workbooks: open the isolated dashboard, stop the copy, then rerun with --source-person <production profile UUID>"
        : `workbooks: ${String(imported.created)} created, ${String(imported.refreshed)} refreshed, ${String(imported.unchanged)} unchanged, ${String(imported.keptLocal)} kept local (backup generation ${String(imported.sourceBackup.authorityGeneration)})`,
      ...(imported === undefined ? [] : [`history: ${String(imported.history.runs)} runs, ${String(imported.history.timeline_events)} timeline events, ${String(imported.history.notifications)} notifications`]),
      `start: npm run dashboard   (in ${options.copyPath})`,
    ].join("\n");
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    throw error;
  } finally { if (!retain) await lock.close(); }
}

async function profileCommand(): Promise<string> {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { "source-person": { type: "string" }, remove: { type: "boolean" } },
  });
  const [branch] = z.tuple([z.string()]).parse(positionals);
  if (process.platform === "win32") checkedLocalAppData();
  const copy = CopyProfileSchema.safeParse(branch);
  if (!copy.success) {
    if (values["source-person"] !== undefined) throw new ProfileCopyRefusedError("branch-import-refused", branch);
    process.env[RUNTIME_PROFILE_ENV] = "development";
    return runBranchCopy({ branch, remove: values.remove === true });
  }
  const profile = copy.data;
  if (values.remove) throw new ProfileCopyRefusedError("installed-profile-removal-refused", profile);
  const sourceProfile = z.uuid().optional().parse(values["source-person"]);
  process.env[RUNTIME_PROFILE_ENV] = profile;
  const { applicationDataWorkspace } = await import("../../src/backend/app/config/runtime-isolation.js");
  const copyPath = join(homedir(), "Projects", profile === "staging" ? "hr-relay-staging" : "hr-relay-dev");
  return runProfileCopy({
    profile, copyPath, sourceProfile, repository: fileURLToPath(new URL("../..", import.meta.url)),
    sourceWorkspace: applicationDataWorkspace(undefined, "production"),
    targetWorkspace: applicationDataWorkspace(undefined, profile),
  });
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  process.stdout.write(`${await profileCommand()}\n`);
}
