import { spawn } from "node:child_process";
import { createPublicKey, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { appendFile, copyFile, open, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { macBundleIdentity, MacUpdateLaunchSchema, macUpdateMarker } from "./mac-installer.js";
import { installedMacBundle, MacUpdateLocationError, prepareMacUpdate, ReleaseUnavailableError, type StagedMacUpdate } from "./mac-release.js";

export { reportMacUpdateReady, UPDATE_READY_SWITCH, UPDATE_ROLLBACK_SWITCH } from "./mac-installer.js";
export { requestIdleMacQuit } from "./mac-quit.js";

const RELEASE_URL = "https://github.com/julianthant/hr-relay/releases/latest/download/";
const INTERVAL_MS = 24 * 60 * 60_000;

export function canStartMacApp(userData: string, readinessAddress?: string): boolean {
  try {
    const token = readFileSync(macUpdateMarker(userData), "utf8");
    return readinessAddress?.split(":")[1] === token;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return readinessAddress === undefined;
    throw error;
  }
}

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
    const publicKey = createPublicKey(await readFile(join(resources, "release-signing-ed25519.pub.pem")));
    const update = await prepareMacUpdate({ installedBundle: bundle, installedVersion: this.#pending?.update.version ?? version,
      arch: process.arch, publicKey, releaseUrl: new URL(RELEASE_URL), signal });
    if (signal.aborted || this.#admission !== undefined) {
      await rm(update.directory, { recursive: true, force: true });
      return;
    }
    const previous = this.#pending;
    this.#pending = { update, installedIdentity };
    if (previous !== undefined) await rm(previous.update.directory, { recursive: true, force: true });
  }

  check(): void {
    if (this.#checking !== undefined || this.#cancel.signal.aborted || this.#admission !== undefined) return;
    this.#checking = this.#refresh().catch(async error => {
      if (this.#cancel.signal.aborted || error instanceof ReleaseUnavailableError || error instanceof Error
        && error.message === "Release version is not newer than the installed version") return;
      if (error instanceof MacUpdateLocationError) this.#host.onLocationError(error.message);
      else await this.report(error);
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
    const marker = macUpdateMarker(userData);
    try {
      await writeFile(marker, token, { flag: "wx", mode: 0o600 });
      try {
        const child = spawn(join(resources, "node", "bin", "node"), [helper, JSON.stringify(plan)], {
          cwd: "/", detached: true, stdio: ["ignore", log.fd, log.fd], env: workerBootstrapEnvironment(),
        });
        await once(child, "spawn");
        child.unref();
      } catch (error) {
        await unlink(marker);
        throw error;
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
    await rm(this.#pending.update.directory, { recursive: true, force: true });
  }
}
