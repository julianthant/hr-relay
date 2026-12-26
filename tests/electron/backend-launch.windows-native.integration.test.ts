import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { prepareWindowsBackend } from "../../electron/backend-launch.js";

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function installation() {
  const resources = mkdtempSync(join(realpathSync(tmpdir()), "Relay 東京 "));
  folders.push(resources);
  const root = join(resources, "relay");
  const local = join(resources, "Local Data");
  const node = join(resources, "node", "node.exe");
  const output = join(root, "dist", "backend");
  const id = "a".repeat(64);
  const entry = join(output, id, "relay-backend.js");
  mkdirSync(join(resources, "node"));
  mkdirSync(local);
  mkdirSync(join(output, id), { recursive: true });
  writeFileSync(join(output, "current"), id);
  writeFileSync(entry, "");
  return { resources, root, node, local, entry };
}

describe.skipIf(process.platform !== "win32")("packaged Windows backend", () => {
  it("starts the installed Node with the production workspace and stops it over IPC", async () => {
    const { resources, root, node, local, entry } = installation();
    copyFileSync(process.execPath, node);
    await build({
      bundle: true, platform: "node", format: "cjs", outfile: entry,
      stdin: { resolveDir: process.cwd(), contents: `
        import { currentApplicationDataHostFacts, installedApplicationDataWorkspace } from "./src/backend/app/config/launch-workspace.ts";
        import { readRuntimeProfile, workerBootstrapEnvironment } from "./src/models/config/secrets.ts";
        const workspace = installedApplicationDataWorkspace(currentApplicationDataHostFacts(), readRuntimeProfile());
        const worker = workerBootstrapEnvironment();
        process.once("message", message => {
          if (message.type !== "relay-dashboard-stop") throw new Error("unexpected stop");
          process.send({ type: "relay-dashboard-stopped", state: "clean" });
          process.disconnect();
        });
        process.send({ type: "hrauto-dashboard-ready", workspace, node: process.execPath, root: process.cwd(), entry: process.argv[1],
          secret: process.env.SENTINEL_SECRET, disposable: process.env.RELAY_DISPOSABLE_PROFILE_WORKSPACE,
          workerLocal: worker.LOCALAPPDATA, workerSecret: worker.SENTINEL_SECRET });
      ` },
    });
    const start = prepareWindowsBackend(resources, {
      LOCALAPPDATA: local, PATH: "", SENTINEL_SECRET: "invented", RELAY_RUNTIME_PROFILE: "staging",
      RELAY_DISPOSABLE_PROFILE_WORKSPACE: join(resources, "wrong"),
    });
    const child = start();
    const closed = once(child, "close");
    const signal = AbortSignal.timeout(10_000);
    try {
      const [ready] = await once(child, "message", { signal });
      expect(ready).toEqual({ type: "hrauto-dashboard-ready", workspace: join(local, "Relay"), node, root, entry });
      const stopped = once(child, "message", { signal });
      child.send({ type: "relay-dashboard-stop" });
      expect((await stopped)[0]).toEqual({ type: "relay-dashboard-stopped", state: "clean" });
      expect(await closed).toEqual([0, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  });

  it.each([
    ["missing executable", /node\.exe/u],
    ["bad root", /relay folder/u],
    ["missing entry", /backend/u],
    ["absent local data", /LOCALAPPDATA/u],
    ["missing folder", /LOCALAPPDATA/u],
    ["invalid drive", /LOCALAPPDATA/u],
  ] as const)("refuses %s without creating a workspace", (problem, reason) => {
    const { resources, root, node, local, entry } = installation();
    if (problem !== "missing executable") writeFileSync(node, "");
    if (problem === "bad root") {
      rmSync(root, { recursive: true });
      writeFileSync(root, "");
    }
    if (problem === "missing entry") rmSync(entry);
    const env: NodeJS.ProcessEnv = { LOCALAPPDATA: local, APPDATA: join(resources, "Roaming") };
    if (problem === "absent local data") delete env.LOCALAPPDATA;
    if (problem === "missing folder") env.LOCALAPPDATA = join(resources, "missing");
    if (problem === "invalid drive") env.LOCALAPPDATA = "1:\\Local";
    const before = readdirSync(resources, { recursive: true });
    expect(() => prepareWindowsBackend(resources, env)).toThrow(reason);
    expect(readdirSync(resources, { recursive: true })).toEqual(before);
  });
});
