import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { digestFiles, filesUnder } from "../../../runtime/source-digest.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { DashboardBuildStampSchema, type DashboardBuildStamp } from "../../../../models/dashboard/environment.js";

export const DASHBOARD_BUILD_IDENTITY_FILE = "dashboard-build-identity.json";
export const DASHBOARD_BUILD_COMMAND = "npm run web:build";

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);
export const DashboardBuildIdentitySchema = z.strictObject({
  stampVersion: z.literal(1),
  inputDigest: Sha256Schema,
  outputDigest: Sha256Schema,
  buildScript: z.literal(DASHBOARD_BUILD_COMMAND),
  builtAt: z.string().datetime({ offset: true }),
});
export type DashboardBuildIdentity = z.infer<typeof DashboardBuildIdentitySchema>;

const INPUT_ROOTS = ["src"] as const;
const INPUT_FILES = [
  "config/dashboard-workflow-sources.json",
  "vite.dashboard.config.ts",
  "tsconfig.json",
  "package.json",
  "package-lock.json",
] as const;

export function computeDashboardBuildInputDigest(repoRoot: string): string {
  const root = resolve(repoRoot);
  const files: string[] = [];
  for (const inputRoot of INPUT_ROOTS) filesUnder(join(root, inputRoot), files);
  for (const inputFile of INPUT_FILES) {
    const path = join(root, inputFile);
    if (!lstatSync(path).isFile()) throw new Error(`dashboard build input is not a regular file: ${inputFile}`);
    files.push(path);
  }
  if (files.length === 0) throw new Error("dashboard build input scan resolved no files");
  return digestFiles(root, files.sort());
}

export function computeDashboardBuildOutputDigest(distDir: string): string {
  const root = resolve(distDir);
  const entries: { path: string; kind: "file" | "symlink"; bytes: Buffer }[] = [];
  const visit = (directory: string): void => {
    const info = lstatSync(directory);
    if (!info.isDirectory()) throw new Error("dashboard bundle root or directory is not a regular directory");
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      const name = relative(root, path).split(sep).join("/");
      if (name === DASHBOARD_BUILD_IDENTITY_FILE) continue;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) entries.push({ path: name, kind: "file", bytes: readFileSync(path) });
      else if (entry.isSymbolicLink()) entries.push({ path: name, kind: "symlink", bytes: Buffer.from(readlinkSync(path)) });
      else throw new Error(`dashboard bundle contains an unsafe entry: ${name}`);
    }
  };
  visit(root);
  if (entries.length === 0) throw new Error("dashboard bundle emitted no files");
  const hash = createHash("sha256");
  for (const entry of entries.sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(entry.path);
    hash.update("\0");
    hash.update(entry.kind);
    hash.update("\0");
    hash.update(createHash("sha256").update(entry.bytes).digest("hex"));
    hash.update("\n");
  }
  return hash.digest("hex");
}

export function dashboardBuildIdentityPath(distDir: string): string {
  return join(distDir, DASHBOARD_BUILD_IDENTITY_FILE);
}

export function readDashboardBuildIdentity(distDir: string): DashboardBuildIdentity | undefined {
  const path = dashboardBuildIdentityPath(distDir);
  if (!existsSync(path)) return undefined;
  if (!lstatSync(path).isFile()) throw new Error("dashboard bundle identity is not a regular file");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error: unknown) {
    throw new Error("dashboard bundle identity is unreadable", { cause: error });
  }
  return DashboardBuildIdentitySchema.parse(parsed);
}

export function writeDashboardBuildIdentity(input: Readonly<{ repoRoot: string; distDir: string }>): DashboardBuildIdentity {
  const identity = DashboardBuildIdentitySchema.parse({
    stampVersion: 1,
    inputDigest: computeDashboardBuildInputDigest(input.repoRoot),
    outputDigest: computeDashboardBuildOutputDigest(input.distDir),
    buildScript: DASHBOARD_BUILD_COMMAND,
    builtAt: systemClock.now().toISOString(),
  });
  const path = dashboardBuildIdentityPath(input.distDir);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const descriptor = openSync(temporary, "wx", 0o644);
  try {
    writeFileSync(descriptor, `${JSON.stringify(identity, null, 2)}\n`);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  try {
    renameSync(temporary, path);
  } catch (error: unknown) {
    unlinkSync(temporary);
    throw error;
  }
  return identity;
}

export type DashboardBuildState =
  | Readonly<{ state: "current"; identity: DashboardBuildIdentity }>
  | Readonly<{ state: "stale"; reason: string }>;

export function dashboardBuildState(input: Readonly<{ distDir: string; repoRoot: string }>): DashboardBuildState {
  try {
    const identity = readDashboardBuildIdentity(input.distDir);
    if (identity === undefined) return { state: "stale", reason: `missing ${DASHBOARD_BUILD_IDENTITY_FILE}` };
    const inputDigest = computeDashboardBuildInputDigest(input.repoRoot);
    if (identity.inputDigest !== inputDigest) return { state: "stale", reason: "bundle inputs changed after build" };
    const outputDigest = computeDashboardBuildOutputDigest(input.distDir);
    if (identity.outputDigest !== outputDigest) return { state: "stale", reason: "bundle bytes changed after build" };
    return { state: "current", identity };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "unknown identity error";
    return { state: "stale", reason: `invalid build identity or bundle: ${message}` };
  }
}

const verifiedThisProcess = new Map<string, DashboardBuildIdentity>();

function verificationKey(input: Readonly<{ distDir: string; repoRoot: string }>): string | undefined {
  const stamp = lstatSync(dashboardBuildIdentityPath(input.distDir), { bigint: true, throwIfNoEntry: false });
  if (stamp?.isFile() !== true) return undefined;
  return JSON.stringify([resolve(input.repoRoot), resolve(input.distDir), String(stamp.dev), String(stamp.ino), String(stamp.size), String(stamp.mtimeNs), String(stamp.ctimeNs)]);
}

export function assertDashboardBuildCurrent(input: Readonly<{ distDir: string; repoRoot: string }>): DashboardBuildIdentity {
  const key = verificationKey(input);
  const verified = key === undefined ? undefined : verifiedThisProcess.get(key);
  if (verified !== undefined) return verified;
  const result = dashboardBuildState(input);
  if (result.state !== "current") throw new Error(`dashboard bundle refused: ${result.reason}; run \`${DASHBOARD_BUILD_COMMAND}\``);
  if (key !== undefined) verifiedThisProcess.set(key, result.identity);
  return result.identity;
}

function gitLine(repoRoot: string, args: readonly string[]): string | undefined {
  const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  if (result.error !== undefined || result.status !== 0) return undefined;
  const line = result.stdout.trim();
  return line === "" ? undefined : line;
}

export function readDashboardBuildStamp(repoRoot: string, ref: string | undefined): DashboardBuildStamp {
  const commit = gitLine(repoRoot, ["rev-parse", "--short", "HEAD"]);
  const head = gitLine(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = ref ?? (head === "HEAD" ? undefined : head);
  return DashboardBuildStampSchema.parse({ ...(commit === undefined ? {} : { commit }), ...(branch === undefined ? {} : { branch }) });
}
