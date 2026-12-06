import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { REFUSAL_CASES, refusalProbePath } from "./refusal-probe.js";

const run = promisify(execFile);
const scenariosPath = join(import.meta.dirname, "../../../scripts/seeds/scenarios.ts");
const node = ["--conditions=development", "--import", "tsx"];
const archives = (directory: string): string[] => readdirSync(directory, { recursive: true, encoding: "utf8" })
  .filter(entry => entry.includes("imported-history"));

function child(args: string[], profile: string | undefined) {
  const env = { ...process.env };
  if (profile === undefined) delete env[RUNTIME_PROFILE_ENV]; else env[RUNTIME_PROFILE_ENV] = profile;
  return run(process.execPath, [...node, ...args], { env, timeout: 25_000 });
}

it.each(REFUSAL_CASES)("seedPreviewHistory refuses the %s destination and writes no archive", async refusal => {
  const { stdout } = await child([refusalProbePath, refusal], "development");
  const [directory, name] = (stdout.split("\n").find(line => line.startsWith("refusal-result "))?.slice("refusal-result ".length) ?? "").split(" ");
  expect(name).not.toBe("no-refusal");
  expect(name).toMatch(/Error$/u);
  expect(archives(directory ?? "")).toEqual([]);
  rmSync(directory ?? "", { recursive: true, force: true });
});

it.each([undefined, "production"])("the scenario seeder refuses runtime profile %s", async profile => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-scenario-refusal-")));
  try {
    await expect(child([scenariosPath, "empty", directory], profile)).rejects.toMatchObject({ stderr: expect.stringContaining("preview-seed-requires-development-process") });
    expect(readdirSync(directory)).toEqual([]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("the scenario seeder leaves a non-empty store untouched and refuses it", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-scenario-refusal-")));
  try {
    writeFileSync(join(directory, "existing.txt"), "keep");
    await expect(child([scenariosPath, "empty", directory], "development")).rejects.toMatchObject({ stderr: expect.stringContaining("preview-seed") });
    expect(readdirSync(directory)).toEqual(["existing.txt"]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it.each([["unknown scenario", ["nope", "/tmp/x"]], ["missing directory", ["empty"]], ["extra argument", ["empty", "/tmp/x", "more"]]])(
  "the scenario command refuses %s", async (_title, args) => {
    await expect(child([scenariosPath, ...args], "development")).rejects.toMatchObject({ stderr: expect.stringContaining("preview-seed-arguments") });
  });
