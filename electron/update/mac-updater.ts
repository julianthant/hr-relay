import { spawn } from "node:child_process";
import { createPublicKey, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, copyFile, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { net } from "electron";
import { workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { macBundleIdentity, MacUpdateLaunchSchema } from "./mac-installer.js";
import {
  carriesLoopbackFeedMarker, installedMacBundle, MacStageCleanupError, MacUpdateLocationError,
  macReleaseUrl, prepareMacUpdate, ReleaseUnavailableError, removeMacStage, type StagedMacUpdate,
} from "./mac-release.js";
import { clearMacUpdateMarker, writeMacUpdateMarker } from "./mac-update-marker.js";

export { reportMacUpdateReady, UPDATE_READY_SWITCH, UPDATE_ROLLBACK_SWITCH } from "./mac-installer.js";
export { requestIdleMacQuit } from "./mac-quit.js";
export { macUpdateStartup } from "./mac-update-marker.js";

const INTERVAL_MS = 24 * 60 * 60_000;

interface MacUpdaterHost {
  executable: string;
  version: string;
  resources: string;
  userData: string;
  userDataOverride: string | undefined;
  canOffer(): Promise<boolean>;
  confirmRestart(version: string): Promise<boolean>;
  onLocationError(message: string): void;
  requestRestart(): Promise<void>;
  authorizeIdleQuit(): Promise<boolean>;
  defer: boolean;
}

async function discardStage(directory: string, report: (error: unknown) => Promise<void>): Promise<void> {
  try { removeMacStage(directory); }
  catch (error) { await report(error); }
}

function releaseAsset(url: URL, options: RequestInit): Promise<Response> {
  return net.fetch(url.href, { ...options, cache: "no-store" });
}

interface PendingUpdate {
  update: StagedMacUpdate;
  installedIdentity: string;
}

export class MacUpdater {
  readonly #host: MacUpdaterHost;
  readonly #cancel = new AbortController();
  readonly #logPath: string;
  readonly #interval: ReturnType<typeof setInterval>;
  #pending: PendingUpdate | undefined;
  #admission: Promise<boolean> | undefined;
  #checking: Promise<void> | undefined;
  #offered: StagedMacUpdate | undefined;
  #offering = false;
  #locationReported = false;

  constructor(host: MacUpdaterHost) {
    this.#host = host;
    this.#logPath = join(host.userData, "mac-update.log");
    this.#interval = setInterval(() => { this.check(); }, INTERVAL_MS).unref();
    if (!host.defer) this.check();
  }

  async report(error: unknown): Promise<void> {
    try { await appendFile(this.#logPath, `${String(error)}\n`, { mode: 0o600 }); }
    catch (logError) { process.stderr.write(`Mac updater: ${String(error)} (${String(logError)})\n`); }
  }

  offer(): void {
    void this.#maybeOffer().catch(error => this.report(error));
  }

  async #maybeOffer(): Promise<void> {
    const update = this.#pending?.update;
    const { signal } = this.#cancel;
    if (this.#offering || this.#admission !== undefined || update === undefined || update === this.#offered || signal.aborted) return;
    this.#offering = true;
    try {
      if (!await this.#host.canOffer() || this.#pending?.update !== update || signal.aborted) return;
      this.#offered = update;
      if (await this.#host.confirmRestart(update.version) && this.#pending?.update === update && !signal.aborted) await this.#host.requestRestart();
    } finally { this.#offering = false; }
  }

  async #refresh(): Promise<void> {
    if (process.arch !== "arm64" && process.arch !== "x64") return;
    const { executable, version, resources } = this.#host;
    const { signal } = this.#cancel;
    const bundle = await installedMacBundle(executable, version, signal);
    const installedIdentity = await macBundleIdentity(bundle);
    const releaseUrl = macReleaseUrl({ argv: process.argv, loopbackFeed: await carriesLoopbackFeedMarker(resources) });
    const publicKey = createPublicKey(await readFile(join(resources, "release-signing-ed25519.pub.pem")));
    const update = await prepareMacUpdate({ installedBundle: bundle, installedVersion: this.#pending?.update.version ?? version,
      arch: process.arch, publicKey, releaseUrl, fetchAsset: releaseAsset, signal });
    if (signal.aborted || this.#admission !== undefined) {
      await discardStage(update.directory, error => this.report(error));
      return;
    }
    const previous = this.#pending;
    this.#pending = { update, installedIdentity };
    if (previous !== undefined) await discardStage(previous.update.directory, error => this.report(error));
  }

  check(): void {
    if (this.#checking !== undefined || this.#cancel.signal.aborted || this.#admission !== undefined) return;
    this.#checking = this.#refresh().catch(async error => {
      if (error instanceof MacStageCleanupError) { await this.report(error); return; }
      if (this.#cancel.signal.aborted || error instanceof ReleaseUnavailableError || error instanceof Error
        && error.message === "Release version is not newer than the installed version") return;
      if (!(error instanceof MacUpdateLocationError)) { await this.report(error); return; }
      if (this.#locationReported) return;
      this.#locationReported = true;
      this.#host.onLocationError(error.message);
    }).finally(() => {
      this.#checking = undefined;
      this.offer();
    });
  }

  async #handOff(staged: PendingUpdate): Promise<void> {
    const { userData, userDataOverride, resources } = this.#host;
    const token = randomUUID();
    const plan = MacUpdateLaunchSchema.parse({ ...staged, token, userData, parentPid: process.pid,
      args: userDataOverride === undefined ? [] : [`--user-data-dir=${userDataOverride}`] });
    const helper = join(staged.update.directory, "mac-installer.mjs");
    await copyFile(join(resources, "app.asar", "mac-installer.mjs"), helper);
    const log = await open(this.#logPath, "a", 0o600);
    try {
      const child = spawn(join(resources, "node", "bin", "node"), [helper], {
        cwd: "/", detached: true, stdio: ["pipe", log.fd, log.fd], env: workerBootstrapEnvironment(),
      });
      try {
        await once(child, "spawn");
        if (child.pid === undefined || child.stdin === null) throw new Error("The Mac installer could not receive its launch plan.");
        await writeMacUpdateMarker(userData, { token, helperPid: child.pid, update: plan.update });
        await pipeline([JSON.stringify(plan)], child.stdin);
      } catch (error) {
        clearMacUpdateMarker(userData, token);
        throw error;
      } finally {
        child.stdin?.destroy();
        child.unref();
      }
    } finally { await log.close().catch(error => this.report(error)); }
  }

  async tryInstallOnQuit(): Promise<boolean> {
    if (this.#pending === undefined || this.#admission !== undefined || this.#cancel.signal.aborted) return false;
    this.#admission = this.#host.authorizeIdleQuit().catch(async error => { await this.report(error); return false; });
    if (await this.#admission) return true;
    this.#admission = undefined;
    return false;
  }

  async finishShutdown(clean: boolean): Promise<void> {
    clearInterval(this.#interval);
    this.#cancel.abort();
    await this.#checking;
    if (this.#pending === undefined) return;
    if (clean && await this.#admission === true) {
      try { await this.#handOff(this.#pending); return; }
      catch (error) { await this.report(error); }
    }
    removeMacStage(this.#pending.update.directory);
  }
}
