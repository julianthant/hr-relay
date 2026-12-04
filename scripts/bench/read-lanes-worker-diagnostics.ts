import { writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { serializeTokenedErrorCauses } from "../../src/models/failures/error-origins.js";

const workerProbe = "relay.read-lanes.g4.worker-log";

export function withG4WorkerDiagnostics(source: string): string {
  const workerLoader = /\.\.\.workerExecArgv\([^)]*\)\s*,/u;
  if (source.split(workerLoader).length !== 2) throw new Error("read-lanes-g4-worker-launch-seam-changed");
  return source.replace(workerLoader, found => `${found}"--import",${JSON.stringify(import.meta.url)},`);
}

export function bindG4WorkerExitDiagnostics(source: string): string {
  const workerExit = /\bprocess\.stderr\.write\s*\(\s*`\$\{JSON\.stringify\s*\(\s*\{\s*code\s*:\s*"WORKER_EXIT_FAILED"/u;
  if (source.split(workerExit).length !== 2) throw new Error("read-lanes-g4-worker-exit-seam-changed");
  return source.replace(workerExit, found => `globalThis[Symbol.for(${JSON.stringify(workerProbe)})](error);\n${found}`);
}

export function g4WorkerLogFailure(error: unknown) {
  const causes = serializeTokenedErrorCauses(error);
  if (!causes.some(cause => cause.name === "WorkerLogChannelError")) return undefined;
  return { code: "G4_WORKER_LOG_CHANNEL_FAILED", causes: causes.map(({ name, code, reason, token }) => ({ name, code, reason, token })) };
}

function reportG4WorkerLogFailure(error: unknown): void {
  const report = g4WorkerLogFailure(error);
  if (report !== undefined) writeSync(process.stderr.fd, `${JSON.stringify(report)}\n`);
}

if (process.argv[2] === "cli" && process.argv[3] === "worker") {
  Object.defineProperty(globalThis, Symbol.for(workerProbe), { value: reportG4WorkerLogFailure });
  const bootstrap = new URL("../../src/backend/app/bootstrap/secure-env-bootstrap.ts", import.meta.url).href;
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== bootstrap) return loaded;
    if (typeof loaded.source !== "string") throw new Error("read-lanes-g4-worker-loader-source-refused");
    return { ...loaded, source: bindG4WorkerExitDiagnostics(loaded.source) };
  } });
}
