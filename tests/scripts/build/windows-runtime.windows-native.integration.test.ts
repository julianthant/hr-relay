import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { verifyWindowsRuntime, windowsRuntimeDigest } from "../../../scripts/build/windows-integrity.js";
import { fileHash } from "../../../scripts/build/windows-modules.js";
import { filesUnder } from "../../../src/backend/runtime/source-digest.js";
import { captureWindowsTree } from "../../support/helpers/windows-runtime-job.js";
import { createWindowsPrivateFixture } from "../../support/helpers/windows-private-path-fixture.js";

function reportSize(folder: string, label: string) {
  const files: string[] = [];
  filesUnder(folder, files);
  const bytes = files.reduce((sum, file) => sum + statSync(file).size, 0);
  process.stdout.write(`${label}: ${files.length} files, ${bytes} bytes\n`);
}

it.skipIf(process.platform !== "win32")("runs the packaged Windows observers offline and refuses changed files before opening SQLite", { timeout: 240_000 }, async () => {
  const fixture = createWindowsPrivateFixture();
  const deadline = AbortSignal.timeout(230_000);
  try {
    const resources = join(fixture.root, "Relay 東京");
    await captureWindowsTree(["--import", "tsx", "tests/electron/bundle/windows-runtime-prepare.ts", resources], {
      executable: process.execPath, cwd: process.cwd(), env: process.env, timeoutMs: 230_000, deadline,
    });
    reportSize(resources, "Windows resources");
    reportSize(join(resources, "relay", "node_modules"), "Runtime packages");
    reportSize(join(resources, "relay", "src"), "Dashboard identity sources");
    const generation = readFileSync(join(resources, "relay", "dist", "backend", "current"), "utf8");
    const cwd = join(resources, "relay");
    const entry = join(cwd, "dist", "backend", generation, "observer-probe.js");
    const options = {
      executable: join(resources, "node", "node.exe"), cwd, timeoutMs: 60_000, deadline,
      env: { PATH: "", SystemRoot: "C:\\Windows", TEMP: fixture.root, TMP: fixture.root, LOCALAPPDATA: fixture.root, USERPROFILE: fixture.root },
    };
    const run = (name: string) => captureWindowsTree(["--no-global-search-paths", entry, join(fixture.root, name)], options);
    expect(existsSync(join(cwd, "node_modules", ".cache"))).toBe(false);
    expect(existsSync(join(cwd, "node_modules", "@heroui", "react"))).toBe(false);
    const backend = join(cwd, "dist", "backend", generation, "relay-backend.js");
    await expect(captureWindowsTree(["--no-global-search-paths", "--no-warnings", backend], options)).rejects.toMatchObject({ code: 1, stderr: "" });
    const digest = { inventory: windowsRuntimeDigest(resources), manifest: fileHash(join(cwd, "dist", "windows-modules.json")) };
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
    const binding = join(cwd, "node_modules", "@napi-rs", "keyring-win32-x64-msvc");
    const outside = join(fixture.root, "node_modules", "@napi-rs", "keyring-win32-x64-msvc");
    mkdirSync(outside, { recursive: true });
    const marker = join(fixture.root, "outside-loaded");
    writeFileSync(join(outside, "index.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded")`);
    renameSync(binding, binding + ".missing");
    try {
      await refused();
      expect(existsSync(marker)).toBe(false);
    } finally {
      renameSync(binding + ".missing", binding);
    }
    const loader = join(cwd, "node_modules", "koffi", "index.cjs");
    const saved = readFileSync(loader);
    const observer = readFileSync(join(fixture.root, "authority.sqlite.observer"), "utf8");
    try {
      writeFileSync(loader, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded")\n${saved.toString("utf8")}`);
      await expect(captureWindowsTree(["--input-type=commonjs", "-e", observer], options)).rejects.toMatchObject({
        code: 1, stdout: JSON.stringify({ state: "refused", message: "WINDOWS_PRIVATE_PATH_REFUSED" }),
      });
      expect(existsSync(marker)).toBe(false);
    } finally {
      writeFileSync(loader, saved);
    }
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
