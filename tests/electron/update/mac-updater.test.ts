import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { net } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { signReleaseManifest } from "../../../electron/release/release-signing.js";
import { installedMacBundle, MacStageCleanupError, MacUpdateLocationError } from "../../../electron/update/mac-release.js";
import { MacUpdater } from "../../../electron/update/mac-updater.js";

const asar = vi.hoisted(() => ({ electron: false }));
const stage = vi.hoisted(() => ({ busy: false, unpacking: undefined as PromiseWithResolvers<void> | undefined, hold: undefined as Promise<void> | undefined }));
vi.mock("electron", () => ({ net: { fetch: vi.fn() } }));
vi.mock(import("node:fs"), async importOriginal => {
  const fs = await importOriginal();
  const refuseAsar = (path: unknown) => {
    if (!asar.electron || process.noAsar === true || typeof path !== "string" || !fs.statSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
    if (fs.readdirSync(path, { recursive: true }).some(entry => String(entry).endsWith("app.asar"))) {
      throw new Error(`ENOTEMPTY: directory not empty, rmdir '${path}'`);
    }
  };
  return { ...fs, rmSync: (path: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
    if (stage.busy && String(path).includes(".relay-update-")) throw Object.assign(new Error("EBUSY: update stage is busy"), { code: "EBUSY" });
    refuseAsar(path);
    fs.rmSync(path, options);
  }, promises: { ...fs.promises, rm: async (path: Parameters<typeof fs.promises.rm>[0], options?: Parameters<typeof fs.promises.rm>[1]) => {
    refuseAsar(path);
    await fs.promises.rm(path, options);
  } } };
});
vi.mock(import("node:fs/promises"), async importOriginal => {
  const [fs, { promises }] = await Promise.all([importOriginal(), import("node:fs")]);
  return { ...fs, rm: promises.rm };
});
vi.mock(import("../../../electron/update/mac-release.js"), async importOriginal => {
  const release = await importOriginal();
  return {
    ...release,
    installedMacBundle: vi.fn(),
    prepareMacUpdate: (input: Parameters<typeof release.prepareMacUpdate>[0]) => release.prepareMacUpdate({
      ...input,
      unpack: async ({ directory }) => {
        const resources = join(directory, "Relay.app", "Contents", "Resources");
        await mkdir(resources, { recursive: true });
        await writeFile(join(resources, "app.asar"), "archive");
        stage.unpacking?.resolve();
        await stage.hold;
      },
    }),
  };
});

afterEach(() => {
  asar.electron = false;
  Object.assign(stage, { busy: false, unpacking: undefined, hold: undefined });
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const host = {
  executable: "/fixture/Relay.app/Contents/MacOS/Relay",
  version: "1.0.0",
  resources: "/fixture/Relay.app/Contents/Resources",
  userData: "/fixture",
  userDataOverride: undefined,
  canOffer: async () => false,
  confirmRestart: async (_version: string) => false,
  onLocationError: vi.fn(),
  requestRestart: async () => {},
  authorizeIdleQuit: async () => false,
  defer: true,
};

it("warns once per launch when the update location is read-only or translocated", async () => {
  const message = "Move Relay to a writable Applications folder and reopen it to install updates.";
  const locate = vi.mocked(installedMacBundle).mockRejectedValue(new MacUpdateLocationError(message));
  for (const launch of [1, 2]) {
    const updater = new MacUpdater(host);
    try {
      updater.check();
      await setImmediate();
      updater.check();
      await setImmediate();
      expect(locate).toHaveBeenCalledTimes(2 * launch);
      expect(host.onLocationError).toHaveBeenCalledTimes(launch);
      expect(host.onLocationError).toHaveBeenLastCalledWith(message);
    } finally {
      await updater.finishShutdown(false);
    }
  }
});

async function stagedRelease(root: string) {
  const installed = join(root, "Relay.app");
  const archive = `Relay-mac-${process.arch}.zip`;
  const contents = "signed bundle";
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  await mkdir(installed);
  await writeFile(join(installed, "release-signing-ed25519.pub.pem"), publicKey.export({ format: "pem", type: "spki" }));
  await writeFile(join(installed, archive), contents);
  const { manifest, signature } = await signReleaseManifest({ version: "2.0.0", directory: installed, names: [archive], privateKey });
  const assets = new Map([
    ["manifest.json", Uint8Array.from(manifest)],
    ["manifest.sig", Uint8Array.from(signature)],
    [archive, new TextEncoder().encode(contents)],
  ]);
  vi.mocked(installedMacBundle).mockResolvedValue(installed);
  const offer = Promise.withResolvers<string>();
  const updater = new MacUpdater({ ...host, resources: installed, userData: root,
    canOffer: async () => true, confirmRestart: async version => { offer.resolve(version); return false; } });
  const failure = Promise.withResolvers<never>();
  vi.spyOn(updater, "report").mockImplementation(async error => { failure.reject(error); });
  const answer = Promise.race([offer.promise, failure.promise]);
  const response = (url: URL | string) => {
    const bytes = assets.get(basename(new URL(url).pathname));
    if (bytes === undefined) throw new Error("Unknown fixture release asset");
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes); controller.close(); },
    }), { headers: { connection: "close", "content-length": String(bytes.byteLength) } });
  };
  return { archive, updater, answer, response };
}

it("offers a verified update after the release download closes its body", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-mac-closed-download-"));
  try {
    const { archive, updater, answer, response } = await stagedRelease(root);
    vi.mocked(net).fetch.mockImplementation(async input => response(typeof input === "string" ? input : input.url));
    vi.stubGlobal("fetch", async (url: URL) => basename(url.pathname) === archive
      ? new Response(new ReadableStream({ start(controller) { controller.error(new Error("undici Parser.finish: !this.paused")); } }))
      : response(url));
    try {
      updater.check();
      await expect(answer).resolves.toBe("2.0.0");
    } finally {
      await updater.finishShutdown(false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("removes the entire uninstalled stage on shutdown when it contains app.asar", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-mac-asar-stage-"));
  try {
    const { updater, answer, response } = await stagedRelease(root);
    vi.stubGlobal("fetch", async (url: URL) => response(url));
    vi.mocked(net).fetch.mockImplementation(async input => response(typeof input === "string" ? input : input.url));
    asar.electron = true;
    try {
      updater.check();
      await expect(answer).resolves.toBe("2.0.0");
    } finally {
      await updater.finishShutdown(false);
    }
    expect(await readdir(root)).toEqual(["Relay.app"]);
  } finally {
    asar.electron = false;
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { scenario: "preparation finishes", unpack: async () => undefined, reported: /EBUSY: update stage is busy/u },
  { scenario: "preparation fails", unpack: async () => { throw new Error("codesign rejected the bundle"); }, reported: MacStageCleanupError },
])("reports a stage it cannot remove when Quit lands as $scenario", async ({ unpack, reported }) => {
  const root = await mkdtemp(join(tmpdir(), "relay-mac-busy-stage-"));
  try {
    const { updater, answer, response } = await stagedRelease(root);
    vi.stubGlobal("fetch", async (url: URL) => response(url));
    vi.mocked(net).fetch.mockImplementation(async input => response(typeof input === "string" ? input : input.url));
    const hold = Promise.withResolvers<void>();
    stage.unpacking = Promise.withResolvers<void>();
    stage.hold = hold.promise.then(unpack);
    updater.check();
    await stage.unpacking.promise;
    stage.busy = true;
    const shutdown = updater.finishShutdown(false);
    hold.resolve();
    await shutdown;
    await expect(answer).rejects.toThrow(reported);
  } finally {
    stage.busy = false;
    await rm(root, { recursive: true, force: true });
  }
});
