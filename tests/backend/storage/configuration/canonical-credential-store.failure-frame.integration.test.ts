import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { it, vi } from "vitest";
import { runCredentialPublicationCrashCase } from "../../../support/helpers/credential-source-retention.js";

vi.mock("node:child_process", async original => {
  const childProcess = await original<typeof import("node:child_process")>();
  return { ...childProcess, fork: vi.fn(childProcess.fork) };
});

it.each([
  { detail: "no timing detail", timing: undefined, tokens: [] },
  { detail: "malformed timing detail", timing: { attempt: 3 }, tokens: [] },
  { detail: "valid timing detail", timing: { attempt: 2, elapsedMs: 41, spawnObserved: true, exitObserved: false },
    tokens: ["native-probe-2-launch-41ms", "native-spawn-observed", "native-exit-unreported"] },
])("reports a pre-marker child failure with $detail after close", async ({ timing, tokens }) => {
  const { fork: realFork } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const diagnostic = "synthetic pre-marker diagnostic";
  const preload = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    const writeFileSync = fs.writeFileSync;
    fs.writeFileSync = (path, ...args) => {
      if (typeof path === "string" && path.endsWith(".credential-publication-" + process.argv.at(-1) + ".json")) {
        const failure = new assert.AssertionError({ message: ${JSON.stringify(diagnostic)} });
        ${timing === undefined ? "" : `failure.relayNativeProbeTiming = ${JSON.stringify(timing)};`}
        throw failure;
      }
      return writeFileSync(path, ...args);
    };
  `;
  let closed = false;
  let stderrBytes = 0;
  vi.mocked(fork).mockImplementationOnce((module, args, options) => {
    const child = realFork(module, args, { ...options, execArgv: [
      ...(options?.execArgv ?? []), "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
    ] });
    child.stderr?.on("data", (bytes: Buffer) => { stderrBytes += bytes.length; });
    child.once("close", () => { closed = true; });
    return child;
  });

  await assert.rejects(runCredentialPublicationCrashCase("before"), error => {
    assert.equal(closed, true);
    assert.equal(stderrBytes, 0);
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /synthetic pre-marker diagnostic/u);
    const [scenario, name, causes, locations] = error.message.split("; ");
    assert.equal(scenario, "credential-publication-crash-failed: protected-crash-before");
    assert.equal(name, "AssertionError");
    assert.equal(causes, ["AssertionError", ...tokens].join(", "));
    assert.match(locations ?? "", /\btests\/support\/processes\/[^;]+:\d+:\d+/u);
    return true;
  });
});
