import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { seedScenarios } from "../../../../../scripts/seeds/scenarios.js";
import { RUNTIME_PROFILE_ENV } from "../../../../../src/models/config/secrets.js";
import type { SeededServer } from "./seeded-bff.js";
import { SEEDED_DAY } from "./seeded-identity.js";

export const SCENARIO_READY_PREFIX = "scenario-host-ready ";

export type PreviewScenario = keyof typeof seedScenarios;

const ReadySchema = z.strictObject({ port: z.number().int().positive(), proof: z.string().min(1) });
const HOST = fileURLToPath(new URL("./scenario-host.ts", import.meta.url));
const READY_MS = 90_000;

/** The resume proof each scenario server issued; the browser stores it so the page opens signed in. */
const resumeProofs = new WeakMap<SeededServer, string>();

export function scenarioResumeProof(server: SeededServer): string | undefined {
  return resumeProofs.get(server);
}

function noLifecycle(scenario: string): never {
  throw new Error(`scenario ${scenario} holds archive rows only; live runs need the live-lifecycle scenario`);
}

/** Starts the real backend over one seeded preview scenario and serves the built dashboard from it. */
export async function startScenarioServer(scenario: PreviewScenario): Promise<SeededServer> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-smoke-scenario-")));
  const host = spawn(process.execPath, ["--conditions=development", "--import", "tsx", HOST, scenario, directory], {
    env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" }, stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise<void>(done => { host.once("close", () => { done(); }); });
  const stop = async (): Promise<void> => {
    host.stdin.end();
    const killer = setTimeout(() => host.kill("SIGKILL"), 30_000);
    await exited;
    clearTimeout(killer);
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    const ready = await new Promise<z.infer<typeof ReadySchema>>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error(`scenario ${scenario} was not ready in ${String(READY_MS)} ms`)); }, READY_MS);
      host.once("close", code => { reject(new Error(`scenario ${scenario} host exited with ${String(code)} before it was ready`)); });
      createInterface({ input: host.stdout }).on("line", line => {
        if (!line.startsWith(SCENARIO_READY_PREFIX)) return;
        clearTimeout(timer);
        resolve(ReadySchema.parse(JSON.parse(line.slice(SCENARIO_READY_PREFIX.length))));
      });
    });
    const server: SeededServer = Object.freeze({
      port: ready.port, baseUrl: `http://127.0.0.1:${String(ready.port)}`, day: SEEDED_DAY, runIds: Object.freeze({}),
      get scripted(): never { return noLifecycle(scenario); },
      get drive(): never { return noLifecycle(scenario); },
      close: stop,
    });
    resumeProofs.set(server, ready.proof);
    return server;
  } catch (error) {
    await stop();
    throw error;
  }
}
