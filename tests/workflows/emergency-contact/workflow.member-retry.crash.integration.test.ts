import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, it, vi } from "vitest";
import { z } from "zod";
import { testProcessImport } from "../../support/compiled-process.js";
import { createEmergencyContactRetryWorld } from "../../support/helpers/backend/emergency-contact-retry-world.js";
import { credentialKeychainTestEnvironment } from "../../support/helpers/credential-keychain-fake.js";

const launch = (args: string[]) => spawn(process.execPath,
  ["--import", testProcessImport(), fileURLToPath(new URL("../../support/processes/ec-member-retry-controller.ts", import.meta.url)), ...args],
  { env: credentialKeychainTestEnvironment(process.env), stdio: ["ignore", "ignore", "pipe", "ipc"] });

const phaseLines = (output: string, prefix: string) => output.split("\n").filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length));

vi.setConfig({ maxConcurrency: Math.min(5, availableParallelism()) });

const world = createEmergencyContactRetryWorld();
let singleFailure: string;
let twoFailures: string;
beforeAll(async () => {
  const started = performance.now();
  const template = await world.prepareTemplate({ failures: 2 });
  assert.equal(template.seed.failuresRemaining, 1);
  singleFailure = JSON.stringify({ ...template, seed: { ...template.seed, failuresRemaining: 0 } });
  twoFailures = JSON.stringify(template);
  await world.cleanup();
  console.info("EC member-retry crash template setup", { milliseconds: Math.round(performance.now() - started) });
});
afterAll(() => world.releaseSources());

for (const boundary of ["settlement", "settlement-failed", "parent-requested", "resume", "resume-rollback", "resume-failed", "before-commit", "retry", "fence", "commit"]) describe.concurrent(`EC crash at ${boundary}`, () => {
  let owner: ReturnType<typeof launch>;
  let closed: Promise<unknown[]>;
  let latest: unknown;
  let output: string[];
  let marks: Record<string, number>;
  let mark: (name: string) => void;
  beforeEach(async context => {
    const started = performance.now();
    output = [];
    marks = {};
    mark = name => { marks[name] = Math.round(performance.now() - started); };
    const template = boundary.startsWith("settlement") || boundary === "parent-requested" ? twoFailures : singleFailure;
    owner = launch(["owner", boundary, template]);
    const errors: string[] = [];
    owner.stderr?.on("data", chunk => {
      errors.push(String(chunk));
      output.push(String(chunk));
    });
    closed = once(owner, "close");
    owner.on("message", value => { latest = value; });
    const owned: { workspace?: string } = {};
    context.onTestFinished(async ({ task }) => {
      console.info("EC crash phases", { boundary, state: task.result?.state, marks, processes: phaseLines(output.join(""), "EC phase "), profile: phaseLines(output.join(""), "EC profile ") });
      if (owner.exitCode === null && owner.signalCode === null) { owner.kill("SIGKILL"); await closed; }
      if (owned.workspace !== undefined) rmSync(owned.workspace, { recursive: true, force: true });
    });
    const initial: unknown[] = await Promise.race([once(owner, "message"), closed.then(() => { throw new Error(`EC owner exited before evidence: ${errors.join("")}`); })]);
    mark("evidence-received");
    owned.workspace = z.object({ workspace: z.string() }).parse(initial[0]).workspace;
  });
  it("retains immutable evidence through an actual process crash and fresh admitted reopen", async () => {
    mark("test-started");
    const [, termination] = await closed; assert.equal(termination, "SIGKILL");
    mark("owner-closed");
    const successor = launch(["successor", boundary, JSON.stringify(latest)]);
    const successorClosed: Promise<unknown[]> = once(successor, "close");
    const errors: string[] = [];
    successor.stderr?.on("data", chunk => {
      errors.push(String(chunk));
      output.push(String(chunk));
    });
    try {
      const proof: unknown[] = await Promise.race([once(successor, "message"), successorClosed.then(() => { throw new Error(`EC successor exited before proof: ${errors.join("")}`); })]);
      mark("proof-received");
      assert.deepEqual(proof[0], { observed: true });
      const [code] = await successorClosed;
      mark("successor-closed");
      assert.equal(code, 0, errors.join(""));
    } finally {
      if (successor.exitCode === null && successor.signalCode === null) { successor.kill("SIGKILL"); await successorClosed; }
    }
  });
});
