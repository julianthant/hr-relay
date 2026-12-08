import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { LINUX_NATIVE_FILES, NATIVE_FILES, readVitestListing, SERIAL_FILES, SERIAL_STORAGE_FILES } from "./ci-files.js";
import { isDirectExecution } from "./scope-files.js";

const projects = ["--project", "unit", "--project", "integration", "--project", "architecture"];
const vitest = "node_modules/vitest/vitest.mjs";
const hostFiles = new Set([...NATIVE_FILES, ...SERIAL_FILES, ...SERIAL_STORAGE_FILES].filter(file => !LINUX_NATIVE_FILES.includes(file)));
const shaSchema = z.string().regex(/^[a-f0-9]{40}$/u);
const count = z.number().int().nonnegative();

export const pcResultSchema = z.strictObject({
  sha: shaSchema,
  counts: z.strictObject({ files: count, passed: count, failed: count }),
  files: z.array(z.discriminatedUnion("status", [
    z.strictObject({ path: z.string().startsWith("tests/"), status: z.literal("pass"), error: z.null(), fingerprint: z.null() }),
    z.strictObject({ path: z.string().startsWith("tests/"), status: z.literal("fail"), error: z.string().min(1), fingerprint: z.string().regex(/^[a-f0-9]{64}$/u) }),
  ])),
});
type PcResult = z.infer<typeof pcResultSchema>;

const reportSchema = z.object({ testResults: z.array(z.object({
  name: z.string(),
  status: z.enum(["passed", "failed"]),
  message: z.string(),
  assertionResults: z.array(z.object({ failureMessages: z.array(z.string()).nullable() })),
})) });
type ReportRow = z.infer<typeof reportSchema>["testResults"][number];

export type PcHost = {
  readonly root: string;
  readonly tempParent: string;
  readonly resultFile: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly run: (program: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>;
};

function parsePcArgs(argv: readonly string[]) {
  const at = argv.indexOf("--sha");
  const sha = shaSchema.safeParse(argv[at + 1]);
  const [filesFlag, ...files] = argv.toSpliced(at, 2);
  const usage = "Usage: test:pc --sha <full-sha> [--files <path...>]";
  if (at < 0 || !sha.success) throw new Error(usage);
  if (filesFlag !== undefined && (filesFlag !== "--files" || files.length === 0)) throw new Error(usage);
  return { sha: sha.data, files: filesFlag === undefined ? undefined : files };
}

export function selectPcFiles(listed: readonly string[], named?: readonly string[]): string[] {
  const suite = [...new Set(listed)].filter(file => !hostFiles.has(file)).sort();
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
  const reported = row.assertionResults.flatMap(test => test.failureMessages ?? [])[0] || row.message
    || "Vitest reported the file failed without an error message";
  const error = stripVTControlCharacters(reported).replaceAll(temp, "<tmp>").replaceAll(root, "<root>");
  return { path, status: "fail", error, fingerprint: pcFingerprint(error) };
}

function readResult(report: string, files: readonly string[], context: { sha: string; root: string; temp: string }): PcResult {
  const { testResults } = reportSchema.parse(JSON.parse(readFileSync(report, "utf8")));
  const rows = new Map(testResults.map(row => [relative(context.root, row.name).replaceAll("\\", "/"), row]));
  const results = files.map(path => {
    const row = rows.get(path);
    if (!row) throw new Error(`Vitest reported no result for ${path}`);
    return fileResult(path, row, context.temp, context.root);
  });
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
  await checked(host, env, process.execPath, [vitest, "list", ...projects, "--filesOnly", `--json=${listing}`]);
  const files = selectPcFiles(readVitestListing(listing, host.root), request.files);
  const report = join(temp, "report.json");
  const code = await host.run(process.execPath, [vitest, "run", ...projects, "--maxWorkers=3", "--passWithNoTests=false",
    "--reporter=verbose", "--reporter=json", `--outputFile.json=${report}`, ...files], env);
  const result = readResult(report, files, { sha: request.sha, root: host.root, temp });
  if (code !== (result.counts.failed ? 1 : 0)) throw new Error(`Vitest exited ${code} with ${result.counts.failed} red file(s)`);
  return result;
}

export async function runPc(argv: readonly string[], host: PcHost): Promise<number> {
  try {
    const request = parsePcArgs(argv);
    if (!host.resultFile) throw new Error("Set FLEET_RESULT_FILE to the result path");
    rmSync(host.resultFile, { force: true });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: host.root, encoding: "utf8" }).trim();
    if (head !== request.sha) throw new Error(`HEAD is ${head}, not ${request.sha}`);
    const temp = mkdtempSync(join(host.tempParent, "relay-tmp."));
    try {
      const result = await runSuite(host, request, temp);
      writeFileSync(host.resultFile, JSON.stringify(result, null, 2) + "\n");
      return result.counts.failed ? 1 : 0;
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  } catch (error) {
    process.stderr.write(`test:pc could not run: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (isDirectExecution(import.meta.url)) {
  const root = resolve(fileURLToPath(import.meta.url), "../../..");
  process.exitCode = await runPc(process.argv.slice(2), {
    root,
    tempParent: "/dev/shm",
    resultFile: process.env.FLEET_RESULT_FILE,
    env: process.env,
    run: (program, args, env) => new Promise((done, reject) => {
      const child = spawn(program, args, { cwd: root, env, stdio: "inherit" });
      child.once("error", reject);
      child.once("close", (code, signal) => code === null ? reject(new Error(`${program} stopped by ${signal}`)) : done(code));
    }),
  });
}
