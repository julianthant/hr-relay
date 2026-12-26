import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { verifyWindowsRuntime, windowsRuntimeDigest } from "../../../scripts/build/windows-integrity.js";
import { prepareWindowsRuntime } from "../../../scripts/build/windows-runtime.js";
import { createWindowsPrivateFixture } from "../../support/helpers/windows-private-path-fixture.js";
import { captureNode } from "../../support/helpers/owned-child.js";

it.skipIf(process.platform !== "win32")("runs the packaged Windows observers offline and refuses changed files before opening SQLite", { timeout: 240_000 }, async () => {
  const fixture = createWindowsPrivateFixture();
  try {
    const resources = join(fixture.root, "Relay 東京");
    const generation = await prepareWindowsRuntime(resources, { "observer-probe": "tests/electron/bundle/windows-runtime-probe.ts" });
    const cwd = join(resources, "relay");
    const entry = join(cwd, "dist", "backend", generation, "observer-probe.js");
    const options = {
      executable: join(resources, "node", "node.exe"), cwd, timeoutMs: 60_000,
      env: { PATH: "", SystemRoot: "C:\\Windows", TEMP: fixture.root, TMP: fixture.root, LOCALAPPDATA: fixture.root, USERPROFILE: fixture.root },
    };
    const run = (name: string) => captureNode(["--no-global-search-paths", entry, join(fixture.root, name)], options);
    expect(existsSync(join(cwd, "node_modules", ".cache"))).toBe(false);
    const backend = join(cwd, "dist", "backend", generation, "relay-backend.js");
    await expect(captureNode(["--no-global-search-paths", "--no-warnings", backend], options)).rejects.toMatchObject({ code: 1, stderr: "" });
    const digest = windowsRuntimeDigest(resources);
    expect(() => verifyWindowsRuntime(resources, digest, "0".repeat(64), "3.3.8")).toThrow(/WINDOWS_PRIVATE_PATH_REFUSED/u);
    expect((await run("authority.sqlite")).stdout).toBe("observers verified");
    const policy = join(cwd, "dist", "windows-observer-policy.cjs");
    const metadata = policy + ".json";
    const original = readFileSync(policy);
    const receipt = readFileSync(metadata);
    const extra = policy + ".extra";
    const refused = async () => {
      await expect(run("untouched.sqlite")).rejects.toMatchObject({ stderr: expect.stringContaining("WINDOWS_PRIVATE_PATH_REFUSED") });
      expect(existsSync(join(fixture.root, "untouched.sqlite"))).toBe(false);
    };
    unlinkSync(policy);
    await refused();
    writeFileSync(policy, Buffer.concat([original, Buffer.from("\r\n")]));
    await refused();
    writeFileSync(policy, receipt);
    writeFileSync(metadata, original);
    await refused();
    writeFileSync(policy, original);
    writeFileSync(metadata, receipt);
    writeFileSync(extra, original);
    await refused();
    unlinkSync(extra);
    writeFileSync(join(cwd, "node_modules", "@koromix", "koffi-win32-x64", "index.js"), "");
    await refused();
  } finally {
    fixture.close();
  }
});
