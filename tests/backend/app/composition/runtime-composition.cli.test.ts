import { default as assert } from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { startRebuildRuntime as startRebuildRuntime_m0 } from "../../../../src/backend/app/composition/runtime-composition.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { type WorkerLoopReport } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { settleEventLoop, signalSeamFake } from "./runtime-composition.signals.js";

describe("isolated runtime composition", () => {
  it("binds the exact rebuild-only resources", () => {
    assert.deepEqual(rebuildRuntimeIsolation, {
      stateRoot: ".tracker/data",
      artifactRoot: ".tracker/data/artifacts",
      backendPort: 3938,
      lockPort: 3939,
      frontendPort: 5174,
      processLockRoot: ".tracker/data/locks",
      browserProfileRoot: ".tracker/data/browsers",
      browserSessionNamespace: "hrauto-rebuild",
    });
  });

  it("executes only the currently owned CLI surface and fails loud for future runtime work", async () => {
    const output: string[] = [];
    await startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: ["phase"], write: (value) => output.push(value) });
    assert.deepEqual(JSON.parse(output[0] ?? ""), {
      completedThrough: "2j",
      active: "3-workflow-migration",
      stateRoot: ".tracker/data",
      artifactRoot: ".tracker/data/artifacts",
      backendPort: 3938,
      frontendPort: 5174,
      browserSessionNamespace: "hrauto-rebuild",
    });
    await startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: ["--help"], write: (value) => output.push(value) });
    assert.match(output[1] ?? "", /Commands/);
    await assert.rejects(
      startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: ["dashboard"], write: () => undefined }),
      /needs its composition seam/,
    );
    await assert.rejects(
      startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: ["unknown"], write: () => undefined }),
      /unknown rebuild command/,
    );
  });

  it("routes `explain` through its injected seam and refuses without one", async () => {
    const output: string[] = [];
    const seen: string[][] = [];
    await startRebuildRuntime_m0({
      isolation: rebuildRuntimeIsolation,
      args: ["explain", "run", "pl-000619-4ebf", "--json"],
      write: (value) => output.push(value),
      explain: (isolation, args) => {
        assert.equal(isolation.stateRoot, ".tracker/data");
        seen.push([...args]);
        return "the explanation";
      },
    });
    assert.deepEqual(seen, [["run", "pl-000619-4ebf", "--json"]]);
    assert.deepEqual(output, ["the explanation"]);
    await assert.rejects(
      startRebuildRuntime_m0({
        isolation: rebuildRuntimeIsolation,
        args: ["explain", "run", "pl-000619-4ebf"],
        write: () => undefined,
      }),
      /needs its composition seam/,
    );
  });

  it("routes `storage doctor` through its injected seam and refuses without one", async () => {
    const output: string[] = [];
    const seen: string[][] = [];
    await startRebuildRuntime_m0({
      isolation: rebuildRuntimeIsolation,
      args: ["storage", "doctor", "--json"],
      write: (value) => output.push(value),
      storage: (isolation, args) => {
        assert.equal(isolation.stateRoot, ".tracker/data");
        seen.push([...args]);
        return Promise.resolve({ output: "the doctor report", exitCode: 0 });
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, [["doctor", "--json"]]);
    assert.deepEqual(output, ["the doctor report"]);
    await assert.rejects(
      startRebuildRuntime_m0({
        isolation: rebuildRuntimeIsolation,
        args: ["storage", "doctor"],
        write: () => undefined,
      }),
      /needs its composition seam/,
    );
  });

  for (const command of ["storage", "test-data"] as const) {
    it(`awaits ${command} output, forwards exact isolation and arguments, and propagates exit status`, async () => {
      const previousExitCode = process.exitCode;
      const output: string[] = [];
      const args = ["check", "--json"];
      try {
        for (const exitCode of [0, 2] as const) {
          process.exitCode = 7;
          let finish: ((outcome: { output: string; exitCode: 0 | 2 }) => void) | undefined;
          const outcome = new Promise<{ output: string; exitCode: 0 | 2 }>(resolve => { finish = resolve; });
          let settled = false;
          const before = output.length;
          const running = startRebuildRuntime_m0({
            isolation: rebuildRuntimeIsolation, args: [command, ...args], write: value => output.push(value),
            [command === "storage" ? "storage" : "testData"]: (isolation: typeof rebuildRuntimeIsolation, rest: readonly string[]) => {
              assert.equal(isolation, rebuildRuntimeIsolation);
              assert.deepEqual(rest, args);
              return outcome;
            },
          }).then(() => { settled = true; });
          await settleEventLoop();
          assert.equal(settled, false);
          assert.equal(output.length, before);
          assert.equal(process.exitCode, 7);
          assert.ok(finish);
          finish({ output: `${command}:${exitCode}`, exitCode });
          await running;
          assert.equal(settled, true);
          assert.equal(output.at(-1), `${command}:${exitCode}`);
          assert.equal(process.exitCode, exitCode === 0 ? 7 : exitCode);
        }
        const failure = new Error(`${command} refused authority`);
        const before = [...output];
        await assert.rejects(startRebuildRuntime_m0({
          isolation: rebuildRuntimeIsolation, args: [command, ...args], write: value => output.push(value),
          [command === "storage" ? "storage" : "testData"]: () => Promise.reject(failure),
        }), error => error === failure);
        assert.deepEqual(output, before);
      } finally {
        process.exitCode = previousExitCode;
      }
    });
  }

  it("forwards OCR arguments and preserves successful and refused command exit status", async () => {
    const previousExitCode = process.exitCode;
    const output: string[] = [];
    try {
      for (const exitCode of [0, 1]) {
        process.exitCode = 7;
        await startRebuildRuntime_m0({
          isolation: rebuildRuntimeIsolation, args: ["ocr", "admit", "submission.json"],
          write: value => output.push(value),
          ocr: args => {
            assert.deepEqual(args, ["admit", "submission.json"]);
            return { output: `ocr:${exitCode}`, exitCode };
          },
        });
        assert.equal(output.at(-1), `ocr:${exitCode}`);
        assert.equal(process.exitCode, exitCode === 0 ? 7 : exitCode);
      }
      const failure = new Error("OCR admission refused");
      await assert.rejects(startRebuildRuntime_m0({
        isolation: rebuildRuntimeIsolation, args: ["ocr", "admit", "submission.json"],
        write: value => output.push(value), ocr: () => { throw failure; },
      }), error => error === failure);
      assert.deepEqual(output, ["ocr:0", "ocr:1"]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("awaits the worker report, publishes only outcome states, and propagates failure without output", async () => {
    const output: string[] = [];
    const report = {
      workerId: "worker-1", workflowId: "separations", stopped: "stop-directive", closure: "proved",
      outcomes: [{ state: "done", runId: "run-1" }, { state: "failed", runId: "run-2", failureId: "failure-2" }],
    } satisfies WorkerLoopReport;
    let finish: ((report: WorkerLoopReport) => void) | undefined;
    const result = new Promise<WorkerLoopReport>(resolve => { finish = resolve; });
    const running = startRebuildRuntime_m0({
      isolation: rebuildRuntimeIsolation, args: ["worker", "separations", "--pool-index", "2", "--drain"],
      write: value => output.push(value), worker: (isolation, args) => {
        assert.equal(isolation, rebuildRuntimeIsolation);
        assert.deepEqual(args, ["separations", "--pool-index", "2", "--drain"]);
        return result;
      },
    });
    await settleEventLoop();
    assert.equal(output.length, 0);
    assert.ok(finish);
    finish(report);
    await running;
    assert.equal(output.length, 1);
    assert.deepEqual(JSON.parse(output[0] ?? ""), {
      workerId: "worker-1", workflowId: "separations", stopped: "stop-directive", closure: "proved", outcomes: ["done", "failed"],
    });
    const failure = new Error("worker admission refused");
    await assert.rejects(startRebuildRuntime_m0({
      isolation: rebuildRuntimeIsolation, args: ["worker", "separations"],
      write: value => output.push(value), worker: () => Promise.reject(failure),
    }), error => error === failure);
    assert.equal(output.length, 1);
  });

  it("uses one registered composer per admitted command and refuses duplicate runtime ownership", async () => {
    vi.resetModules();
    const runtime = await import("../../../../src/backend/app/composition/runtime-composition.js");
    const output: string[] = [];
    const signals = signalSeamFake();
    const seen: string[] = [];
    const record = (command: string, isolation: typeof rebuildRuntimeIsolation, args: readonly string[]) => {
      assert.equal(isolation, rebuildRuntimeIsolation);
      assert.deepEqual(args, ["registered-argument"]);
      seen.push(command);
    };
    try {
      for (const command of ["ocr", "worker", "test-data"]) {
        await assert.rejects(runtime.startRebuildRuntime({
          isolation: rebuildRuntimeIsolation, args: [command, "registered-argument"], write: value => output.push(value),
        }), /needs its composition seam/u);
      }
      assert.equal(output.length, 0);
      runtime.registerExplainComposer((isolation, args) => { record("explain", isolation, args); return "explain"; });
      runtime.registerOcrComposer(args => { assert.deepEqual(args, ["registered-argument"]); seen.push("ocr"); return { output: "ocr", exitCode: 0 }; });
      runtime.registerStorageComposer((isolation, args) => { record("storage", isolation, args); return Promise.resolve({ output: "storage", exitCode: 0 }); });
      runtime.registerTestDataComposer((isolation, args) => { record("test-data", isolation, args); return Promise.resolve({ output: "test-data", exitCode: 0 }); });
      runtime.registerWorkerComposer((isolation, args) => { record("worker", isolation, args); return Promise.resolve({ workerId: "registered-worker", workflowId: "separations", stopped: "idle", closure: "proved", outcomes: [] }); });
      runtime.registerDashboardComposer((isolation, options) => {
        assert.equal(isolation, rebuildRuntimeIsolation);
        assert.deepEqual(options, { frontend: "built-bundle" });
        seen.push("dashboard");
        return Promise.resolve({ port: isolation.backendPort, stop: () => { seen.push("stop"); return Promise.resolve(); } });
      });
      for (const duplicate of [
        () => runtime.registerExplainComposer(() => { throw new Error("duplicate invoked"); }),
        () => runtime.registerOcrComposer(() => { throw new Error("duplicate invoked"); }),
        () => runtime.registerStorageComposer(() => { throw new Error("duplicate invoked"); }),
        () => runtime.registerTestDataComposer(() => { throw new Error("duplicate invoked"); }),
        () => runtime.registerWorkerComposer(() => { throw new Error("duplicate invoked"); }),
        () => runtime.registerDashboardComposer(() => { throw new Error("duplicate invoked"); }),
      ]) assert.throws(duplicate, /already registered; two compositions cannot own one runtime/u);
      const transport = Object.getOwnPropertyDescriptor(process, "connected");
      Object.defineProperty(process, "connected", { configurable: true, value: false });
      try {
        await assert.rejects(runtime.startRebuildRuntime({
          isolation: rebuildRuntimeIsolation, args: ["worker", "separations", "--pool-index", "1"],
          write: value => output.push(value),
        }), /worker-launch-ipc-required/u);
      } finally {
        if (transport === undefined) Reflect.deleteProperty(process, "connected");
        else Object.defineProperty(process, "connected", transport);
      }
      for (const command of ["explain", "ocr", "storage", "test-data"]) {
        await runtime.startRebuildRuntime({ isolation: rebuildRuntimeIsolation, args: [command, "registered-argument"], write: value => output.push(value) });
      }
      const dashboard = runtime.startRebuildRuntime({ isolation: rebuildRuntimeIsolation, args: ["dashboard", "--prod"], signals: signals.seam, write: value => output.push(value) });
      await settleEventLoop();
      signals.emit("SIGINT");
      await dashboard;
      assert.deepEqual(seen, ["explain", "ocr", "storage", "test-data", "dashboard", "stop"]);
      assert.deepEqual(output.slice(0, 4), ["explain", "ocr", "storage", "test-data"]);
      assert.equal(output[4], "dashboard BFF listening on 127.0.0.1:3938 serving dist/dashboard");
      assert.deepEqual(signals.counts, { subscriptions: 1, disposals: 1 });
      await runtime.startRebuildRuntime({ isolation: rebuildRuntimeIsolation, args: ["explain"], write: value => output.push(value), explain: () => "override" });
      assert.equal(output.at(-1), "override");
      assert.equal(seen.filter(command => command === "explain").length, 1);
    } finally {
      vi.resetModules();
    }
  });

  it("falls back to the real process argv and stdout writer the entrypoint relies on", async () => {

    const written: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    const originalArgv = process.argv;
    process.stdout.write = (chunk: unknown): boolean => {
      written.push(String(chunk));
      return true;
    };
    process.argv = [originalArgv[0] ?? "node", "src/cli.ts", "phase"];
    try {
      await startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation });
    } finally {
      process.stdout.write = originalWrite;
      process.argv = originalArgv;
    }
    assert.equal(written.length, 1);
    assert.equal(written[0]?.endsWith("\n"), true);
    assert.deepEqual(JSON.parse(written[0] ?? ""), {
      completedThrough: "2j",
      active: "3-workflow-migration",
      stateRoot: ".tracker/data",
      artifactRoot: ".tracker/data/artifacts",
      backendPort: 3938,
      frontendPort: 5174,
      browserSessionNamespace: "hrauto-rebuild",
    });
  });

  it("defaults an empty argv to the help contract surface", async () => {
    const output: string[] = [];
    await startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: [], write: (value) => output.push(value) });
    assert.equal(output.length, 1);
    const help = output[0];
    assert.ok(help);
    assert.match(help, /^Relay foundation \(complete through 2j; active 3-workflow-migration\)/u);
    assert.match(help, /^Commands:$/mu);
    assert.match(help, /^ {2}dashboard .*1g-spine, port 3938/mu);
    assert.match(help, /^ {2}worker <workflow-id> --pool-index <positive-int>/mu);
    assert.doesNotMatch(help, /dry-run-scenario/u);
  });

  it("rejects the removed dry-run CLI entry", async () => {
    for (const args of [["dry-run-scenario", "separations", "--subject", "finalization-canary"], ["dry-run-scenario", "--help"]]) {
      await assert.rejects(startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args }), /unknown rebuild command: dry-run-scenario/u);
    }
  });

});
