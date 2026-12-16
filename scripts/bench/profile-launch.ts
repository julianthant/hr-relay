import { benchEnvironment } from "./bench-workspace.js";
import { execFile, execFileSync, fork, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdtempSync, realpathSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { DashboardComposeInput } from "../../src/backend/app/composition/dashboard/compose.js";
import type { DashboardApp } from "../../src/backend/transports/http/routes/api-types.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV } from "../../src/models/config/secrets.js";
import type { SEEDED_STORE_PREFIX } from "./seeded-store-binding.js";
import { systemClock } from "../../src/rules/time/clock.js";

export type { ChildProcess };

const g2Start = systemClock.monotonicMs();
const g2Phases = ["build-start", "build-end", "optimize-start", "optimize-end", "report-start", "report-end",
  "shape-start", "shape-end", "authority", "ready", "handoff", "reads", "rebuild", "close", "first-reads", "written"] as const;
export const G2Marker = z.tuple([z.enum(g2Phases), z.enum(["A", "B", ""]), z.string().regex(/^\d+$/u)]);

export function markG2(phase: typeof g2Phases[number], shape?: "A" | "B"): void {
  const root = tmpdir();
  const file = join(root, "g2-phases");
  if (!/^seed-[a-zA-Z0-9]{6}$/u.test(basename(root)) || !existsSync(file)) return;
  const marker = G2Marker.parse([phase, shape ?? "", String(Math.round(systemClock.monotonicMs() - g2Start))]);
  appendFileSync(file, `${marker.join(",")}\n`);
}

export const CloneDashboardReadySchema = z.object({
  type: z.literal("hrauto-dashboard-ready"),
  port: z.int().min(1).max(65535),
});

type ScratchPrefix = "relay-speed-" | "relay-speed-app-" | "relay-bench-code-" | "relay-idle-" | typeof SEEDED_STORE_PREFIX | `relay-checkpoint-${"profiled" | "timed" | "report"}-`;

export function benchDirectory(prefix: ScratchPrefix): string {
  return mkdtempSync(join(realpathSync(prefix === "relay-idle-" ? "/tmp" : tmpdir()), prefix));
}

export function benchServeEnvironment(workspace: string, seeded: boolean, profile = "development"): NodeJS.ProcessEnv {
  const environment = benchEnvironment(profile);
  if (!seeded) environment[DISPOSABLE_PROFILE_WORKSPACE_ENV] = workspace;
  return environment;
}

export function launchBenchBackend(input: {
  entry: string; args: string[]; workspace: string; profile: string; seeded?: boolean;
  cwd?: string; execArgv?: readonly string[]; quiet?: boolean;
}) {
  const { entry, args, workspace, profile, cwd, execArgv = ["--import", "tsx"] } = input;
  const child = fork(entry, args, {
    cwd, execArgv: [...execArgv], stdio: ["ignore", "ignore", input.quiet ? "ignore" : "inherit", "ipc"],
    env: benchServeEnvironment(workspace, input.seeded === true, profile),
  });
  const { promise, resolve, reject } = Promise.withResolvers<{ workspace: string; port: number }>();
  const onMessage = (message: unknown) => {
    if (message === null || typeof message !== "object" || !("type" in message) || message.type !== "hrauto-dashboard-ready") return;
    child.off("message", onMessage);
    const parsed = CloneDashboardReadySchema.safeParse(message);
    if (!parsed.success) reject(parsed.error);
    else resolve({ workspace, port: parsed.data.port });
  };
  child.on("message", onMessage);
  return { child, ready: promise, rejectReady: reject };
}

export async function awaitBenchReady(launch: ReturnType<typeof launchBenchBackend>, closed: Promise<boolean>, timeoutMs: number) {
  const timer = setTimeout(() => launch.rejectReady(new Error("read-lanes-g4-timeout-hrauto-dashboard-ready")), timeoutMs);
  try {
    return await Promise.race([launch.ready, closed.then(() => { throw new Error("read-lanes-g4-backend-closed"); })]);
  } finally { clearTimeout(timer); }
}

export async function listenBench(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port: 0, host: "127.0.0.1", exclusive: true }, resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("bench-listener-port-missing");
  return address.port;
}

export async function freeLockPort(): Promise<number> {
  const server = createServer();
  try { return await listenBench(server); }
  finally { await new Promise<void>(resolve => { server.close(() => { resolve(); }); }); }
}

export function listenProbe(server: Server, path: string) {
  return server.listen(path).unref();
}

export async function startBenchHttp(app: DashboardApp) {
  const { startDashboardHttpServer } = await import("../../src/backend/transports/http/http-server.js");
  return startDashboardHttpServer({ app, port: 0 });
}

export async function startBenchApplication(input: DashboardComposeInput) {
  const { composeDashboardApplication } = await import("../../src/backend/app/composition/dashboard/compose.js");
  return composeDashboardApplication({ ...input, backendPortOverride: 0 });
}

export async function startBenchRuntime(input: DashboardComposeInput) {
  const { composeDashboardRuntime } = await import("../../src/backend/app/composition/dashboard/compose.js");
  return composeDashboardRuntime({ ...input, backendPortOverride: 0, frontendPortOverride: 0 });
}

export function benchGit(args: string[] = ["rev-parse", "HEAD"]): string {
  return execFileSync("git", args, { encoding: "utf8", stdio: "pipe", env: benchEnvironment() }).trim();
}

export function startOperatorTiming(resource: string) {
  return execFileSync("fleet", ["custody", "started", resource, "--operator"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
  });
}

export function buildSpeedProfile(packaged: boolean) {
  const build = packaged ? ["app:package:mac", "--", process.arch] : ["web:build"];
  execFileSync("npm", ["run", ...build], { env: benchEnvironment(), stdio: "inherit" });
}

export function copySpeedApp(directory: string) {
  const app = join(directory, "Relay.app");
  const arch = process.arch === "arm64" ? "mac-arm64" : "mac";
  cpSync(join("dist/mac-package", arch, "Relay.app"), app, { recursive: true, verbatimSymlinks: true });
  return app;
}

export function signSpeedApp(app: string) {
  execFileSync("codesign", ["--force", "--sign", "-", app], { stdio: "inherit", env: benchEnvironment() });
}

export function runSpeedSettings(entry: string, workspace: string, seeded: boolean) {
  return execFileSync(process.execPath, ["--import", "tsx", entry, workspace], {
    env: benchServeEnvironment(workspace, seeded), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
}

export function buildBenchCheckout(cwd: string, inheritInput: boolean): void {
  for (const args of [["ci"], ["run", "web:build"]]) {
    execFileSync("npm", args, { cwd, stdio: inheritInput ? "inherit" : ["ignore", "inherit", "inherit"], env: benchEnvironment() });
  }
}

export function buildBenchServe(cwd: string, entry: string, shape: string) {
  return execFileSync(process.execPath, ["--import", "tsx", entry, shape, String(process.pid)],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], env: benchEnvironment() });
}

export function runBenchShape(args: string[], workspace: string, profile: string, seeded: boolean) {
  return execFileSync(process.execPath, args, { encoding: "utf8", env: benchServeEnvironment(workspace, seeded, profile) });
}

export function buildBenchStore(args: string[], cwd: string | undefined) {
  execFileSync(process.execPath, args, { cwd, stdio: ["ignore", "inherit", "inherit"], env: benchServeEnvironment("", true) });
}

export function launchReadBench(entry: string, workspace: string, profile: string) {
  return spawn(process.execPath, ["--import", "tsx", entry, ...process.argv.slice(2)], {
    env: benchServeEnvironment(workspace, false, profile), stdio: ["inherit", "inherit", "inherit", "ipc"],
  });
}

export function spawnSeededBench(entry: string, directory: string) {
  return spawn(process.execPath, ["--import", "tsx", entry, ...process.argv.slice(2), "--seeded-workspace", directory], {
    stdio: "inherit", env: benchServeEnvironment(directory, true),
  });
}

const sample = promisify(execFile);

export function sampleBenchProcesses(command: "/bin/ps" | "/usr/bin/footprint", args: string[], options: {
  timeout: number; signal: AbortSignal; maxBuffer?: number;
}) {
  return sample(command, args, { ...options, env: benchEnvironment() });
}
