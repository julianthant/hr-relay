import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readReport, writeVitestReport, type ReportRow } from "./vitest-api.js";
import { z } from "zod";
import { nodeMeetsFloor } from "../../src/rules/preflight/node-floor.js";
import { LINUX_NATIVE_FILES, NATIVE_FILES, readVitestListing, SERIAL_FILES, SERIAL_STORAGE_FILES } from "./ci-files.js";
import { isDirectExecution } from "./scope-files.js";
import { maskTestDiagnostic } from "./test-diagnostic.js";

const projects = ["unit", "integration", "architecture"];
const vitest = "node_modules/vitest/vitest.mjs";
const hostFiles = new Set([...NATIVE_FILES, ...SERIAL_FILES, ...SERIAL_STORAGE_FILES].filter(file => !LINUX_NATIVE_FILES.includes(file)));
const shaSchema = z.string().regex(/^[a-f0-9]{40}$/u);
const count = z.number().int().nonnegative();
const packageNodeFloorSchema = z.looseObject({ engines: z.looseObject({ node: z.string() }) });

export const pcResultSchema = z.strictObject({
  sha: shaSchema,
  counts: z.strictObject({ files: count, passed: count, failed: count }),
  files: z.array(z.discriminatedUnion("status", [
    z.strictObject({ path: z.string().startsWith("tests/"), status: z.literal("pass"), error: z.null(), fingerprint: z.null() }),
    z.strictObject({ path: z.string().startsWith("tests/"), status: z.literal("fail"), error: z.string().min(1), fingerprint: z.string().regex(/^[a-f0-9]{64}$/u) }),
  ])),
});
type PcResult = z.infer<typeof pcResultSchema>;

export type PcHost = {
  readonly root: string;
  readonly tempParent: string;
  readonly resultFile: string | undefined;
  readonly manifestFile?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly run: (program: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>;
};

function parsePcArgs(argv: readonly string[], manifest: string | undefined) {
  const at = argv.indexOf("--sha");
  const sha = shaSchema.safeParse(argv[at + 1]);
  const [filesFlag, ...files] = argv.toSpliced(at, 2);
  const usage = "Usage: test:pc --sha <full-sha> [--files <path...>]";
  if (at < 0 || !sha.success) throw new Error(usage);
  if (filesFlag !== undefined && (filesFlag !== "--files" || files.length === 0)) throw new Error(usage);
  if (manifest === undefined) return { sha: sha.data, files: filesFlag === undefined ? undefined : files };
  if (filesFlag !== undefined) throw new Error("Use either --files or FLEET_RERUN_FILES");
  const paths = z.array(z.string().min(1)).min(1).parse(JSON.parse(readFileSync(manifest, "utf8")));
  return { sha: sha.data, files: paths };
}

export function selectPcFiles(listed: readonly string[], named?: readonly string[]): string[] {
  if (new Set(listed).size !== listed.length) throw new Error("Duplicate Vitest listing");
  const suite = listed.filter(file => !hostFiles.has(file)).sort();
  if (!named) return suite;
  const unknown = named.filter(file => !suite.includes(file));
  if (unknown.length) throw new Error(`Not in the full suite: ${unknown.join(", ")}`);
  return [...new Set(named)].sort();
}

export function pcFingerprint(error: string): string {
  const message = error.split(/\n\s+at /u)[0] ?? error;
  const stable = message
    .replaceAll(/<tmp>[^\s'":)]*/gu, "<tmp>")
    .replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{8,}\b/giu, "<id>")
    .replaceAll(/\d+/gu, "<n>")
    .trim();
  return createHash("sha256").update(stable).digest("hex");
}

function fileResult(path: string, row: ReportRow, temp: string, root: string): PcResult["files"][number] {
  if (row.status === "passed") return { path, status: "pass", error: null, fingerprint: null };
  const error = maskTestDiagnostic(row.error, temp, root);
  return { path, status: "fail", error, fingerprint: pcFingerprint(error) };
}

function readResult(report: string, files: readonly string[], context: { sha: string; root: string; temp: string }): PcResult {
  const results = readReport(report, files, context.root).map((row, index) => fileResult(files[index], row, context.temp, context.root));
  const failed = results.filter(file => file.status === "fail").length;
  return pcResultSchema.parse({ sha: context.sha, counts: { files: results.length, passed: results.length - failed, failed }, files: results });
}

function suiteEnvironment(host: PcHost, temp: string): NodeJS.ProcessEnv {
  const workflow = readFileSync(join(host.root, ".github/workflows/checks.yml"), "utf8");
  const fromCi = ["RELAY_TEST_RAM_MB", "RELAY_TEST_TIME_SCALE"].map((key): [string, string] => {
    const value = new RegExp(`^  ${key}: "([0-9.]+)"$`, "mu").exec(workflow)?.[1];
    if (!value) throw new Error(`Missing CI test environment: ${key}`);
    return [key, value];
  });
  return { ...host.env, ...Object.fromEntries(fromCi), RELAY_TEST_NATIVE: "1", TMPDIR: temp, TEMP: temp, TMP: temp };
}

async function checked(host: PcHost, env: NodeJS.ProcessEnv, program: string, args: readonly string[]) {
  const code = await host.run(program, args, env);
  if (code !== 0) throw new Error(`${program} ${args.join(" ")} exited ${code}`);
}

async function runSuite(host: PcHost, request: ReturnType<typeof parsePcArgs>, temp: string): Promise<PcResult> {
  const env = suiteEnvironment(host, temp);
  await checked(host, env, "npm", ["ci"]);
  await checked(host, env, "npx", ["--no-install", "playwright", "install", "chromium"]);
  await checked(host, env, "npm", ["run", "web:build"]);
  const listing = join(temp, "listing.json");
  const projectArgs = projects.flatMap(project => ["--project", project]);
  await checked(host, env, process.execPath, [vitest, "list", ...projectArgs, "--filesOnly", `--json=${listing}`]);
  const files = selectPcFiles(readVitestListing(listing, host.root), request.files);
  if (!files.length) throw new Error("Vitest listed no full-suite files");
  const report = join(temp, "report.json");
  const reportEnv = { ...env, FLEET_RESULT_FILE: undefined, FLEET_RERUN_FILES: undefined };
  const code = await host.run(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--vitest-report", report, ...files], reportEnv);
  const result = readResult(report, files, { sha: request.sha, root: host.root, temp });
  if (code !== (result.counts.failed ? 1 : 0)) throw new Error(`Vitest exited ${code} with ${result.counts.failed} red file(s)`);
  return result;
}

export async function runPc(argv: readonly string[], host: PcHost): Promise<number> {
  try {
    if (!host.resultFile) throw new Error("Set FLEET_RESULT_FILE to the result path");
    rmSync(host.resultFile, { force: true });
    const { engines } = packageNodeFloorSchema.parse(JSON.parse(readFileSync(join(host.root, "package.json"), "utf8")));
    const version = process.versions.node;
    if (!nodeMeetsFloor(version, engines.node)) throw new Error(`Node ${version} is below ${engines.node}`);
    const request = parsePcArgs(argv, host.manifestFile);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: host.root, encoding: "utf8" }).trim();
    if (head !== request.sha) throw new Error(`HEAD is ${head}, not ${request.sha}`);
    const temp = mkdtempSync(join(host.tempParent, "relay-tmp."));
    let result: PcResult;
    try {
      result = await runSuite(host, request, temp);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    writeFileSync(host.resultFile, JSON.stringify(result, null, 2) + "\n");
    return result.counts.failed ? 1 : 0;
  } catch (error) {
    process.stderr.write(`test:pc could not run: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (isDirectExecution(import.meta.url)) {
  const args = process.argv.slice(2);
  const resultFile = process.env.FLEET_RESULT_FILE;
  if (args[0] === "--vitest-report" && resultFile === undefined) {
    await writeVitestReport(args.slice(1), projects);
  } else {
    const root = resolve(fileURLToPath(import.meta.url), "../../..");
    process.exitCode = await runPc(args, {
      root,
      tempParent: "/dev/shm",
      resultFile,
      manifestFile: process.env.FLEET_RERUN_FILES,
      env: process.env,
      run: (program, args, env) => new Promise((done, reject) => {
        const child = spawn(program, args, { cwd: root, env, stdio: "inherit" });
        child.once("error", reject);
        child.once("close", (code, signal) => code === null ? reject(new Error(`${program} stopped by ${signal}`)) : done(code));
      }),
    });
  }
}
