import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { it, vi } from "vitest";
import { runCredentialPublicationCrashCase } from "../../../support/helpers/credential-source-retention.js";

vi.mock("node:child_process", async original => {
  const childProcess = await original<typeof import("node:child_process")>();
  return { ...childProcess, fork: vi.fn(childProcess.fork) };
});

it.each(["no timing detail", "malformed timing detail"])("reports a pre-marker child failure with %s after close", async detail => {
  const { fork: realFork } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const diagnostic = "synthetic pre-marker diagnostic";
  const preload = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    const writeFileSync = fs.writeFileSync;
    fs.writeFileSync = (path, ...args) => {
      if (typeof path === "string" && path.endsWith(".credential-publication-" + process.argv.at(-1) + ".json")) {
        const failure = new assert.AssertionError({ message: ${JSON.stringify(diagnostic)} });
        ${detail === "malformed timing detail" ? "failure.relayNativeProbeTiming = { attempt: 3 };" : ""}
        throw failure;
      }
      return writeFileSync(path, ...args);
    };
  `;
  let closed = false;
  vi.mocked(fork).mockImplementationOnce((module, args, options) => {
    const child = realFork(module, args, { ...options, execArgv: [
      ...(options?.execArgv ?? []), "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
    ] });
    child.once("close", () => { closed = true; });
    return child;
  });

  await assert.rejects(runCredentialPublicationCrashCase("before"), error => {
    assert.equal(closed, true);
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /synthetic pre-marker diagnostic/u);
    assert.match(error.message, /^credential-publication-crash-failed: protected-crash-before; AssertionError;.*\btests\/support\/processes\/[^;]+:\d+:\d+/u);
    return true;
  });
});
