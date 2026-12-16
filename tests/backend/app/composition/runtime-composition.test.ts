import { default as assert } from "node:assert/strict";
import { describe, it } from "vitest";
import { startRebuildRuntime as startRebuildRuntime_m0 } from "../../../../src/backend/app/composition/runtime-composition.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { settleEventLoop, signalSeamFake } from "./runtime-composition.signals.js";

describe("dashboard readiness publication", () => {
  it("publishes only after composition and shutdown subscription, so immediate frontend failure drains", async () => {
    const events: string[] = [];
    let shutdown: (() => void) | undefined;
    await startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: ["dashboard"], write: () => undefined,
      dashboard: async () => { events.push("listening"); return { port: 3938, stop: async () => { events.push("stopped"); } }; },
      signals: { subscribe: handler => {
        events.push("subscribed"); shutdown = () => handler("SIGTERM");
        return () => { events.push("disposed"); };
      } },
      dashboardReady: () => { events.push("ready"); assert.ok(shutdown); shutdown(); },
    });
    assert.deepEqual(events, ["subscribed", "listening", "ready", "stopped", "disposed"]);
  });

  it("never announces readiness after failed composition", async () => {
    let published = false;
    await assert.rejects(startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: ["dashboard"],
      dashboard: async () => { throw new Error("bind refused"); },
      dashboardReady: () => { published = true; },
    }), /bind refused/u);
    assert.equal(published, false);
  });

  it("drains and disposes listeners when readiness publication throws", async () => {
    let stopped = false; let disposed = false;
    await assert.rejects(startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: ["dashboard"], write: () => undefined,
      dashboard: async () => ({ port: 3938, stop: async () => { stopped = true; } }),
      signals: { subscribe: () => () => { disposed = true; } },
      dashboardReady: () => { throw new Error("IPC refused"); },
    }), /IPC refused/u);
    assert.equal(stopped, true); assert.equal(disposed, true);
  });
});

function assertNoProcessSignalListeners(): void {
  assert.equal(
    process.listenerCount("SIGINT"),
    0,
    "this test observes the dashboard's own SIGINT registration; the test process must hold none of its own",
  );
  assert.equal(
    process.listenerCount("SIGTERM"),
    0,
    "this test observes the dashboard's own SIGTERM registration; the test process must hold none of its own",
  );
}

describe("isolated runtime composition", () => {
  it("starts the dashboard through the injected 1g-spine composition seam", async () => {
    const output: string[] = [];
    const seen: number[] = [];
    const signals = signalSeamFake();
    const lifecycle = startRebuildRuntime_m0({
      isolation: rebuildRuntimeIsolation,
      args: ["dashboard"],
      write: (value) => output.push(value),
      signals: signals.seam,
      dashboard: (isolation) => {
        seen.push(isolation.backendPort);
        return Promise.resolve({ port: isolation.backendPort, stop: () => Promise.resolve() });
      },
    });
    await settleEventLoop();
    assert.deepEqual(seen, [3938]);
    assert.match(output[0] ?? "", /127\.0\.0\.1:3938/);
    signals.emit("SIGINT");
    await lifecycle;
  });

  it("parses `--prod` into the built-bundle frontend and refuses any other dashboard argument by name", async () => {
    const modes: string[] = [];
    const signals = signalSeamFake();
    const output: string[] = [];
    const lifecycle = startRebuildRuntime_m0({
      isolation: rebuildRuntimeIsolation,
      args: ["dashboard", "--prod"],
      write: (value) => output.push(value),
      signals: signals.seam,
      dashboard: (isolation, options) => {
        modes.push(options.frontend);
        return Promise.resolve({ port: isolation.backendPort, stop: () => Promise.resolve() });
      },
    });
    await settleEventLoop();
    assert.deepEqual(modes, ["built-bundle"]);
    assert.match(output[0] ?? "", /serving dist\/dashboard/u);
    signals.emit("SIGINT");
    await lifecycle;

    const plain = startRebuildRuntime_m0({
      isolation: rebuildRuntimeIsolation,
      args: ["dashboard"],
      write: () => undefined,
      signals: signals.seam,
      dashboard: (isolation, options) => {
        modes.push(options.frontend);
        return Promise.resolve({ port: isolation.backendPort, stop: () => Promise.resolve() });
      },
    });
    await settleEventLoop();
    assert.deepEqual(modes, ["built-bundle", "vite-dev"]);
    signals.emit("SIGINT");
    await plain;

    await assert.rejects(
      startRebuildRuntime_m0({
        isolation: rebuildRuntimeIsolation,
        args: ["dashboard", "--bogus"],
        write: () => undefined,
        signals: signals.seam,
        dashboard: () => Promise.reject(new Error("must not compose")),
      }),
      /unexpected argument\(s\): --bogus/u,
    );
    await assert.rejects(
      startRebuildRuntime_m0({
        isolation: rebuildRuntimeIsolation,
        args: ["dashboard", "--prod", "--prod"],
        write: () => undefined,
        signals: signals.seam,
        dashboard: () => Promise.reject(new Error("must not compose")),
      }),
      /unexpected argument\(s\): --prod --prod/u,
    );
  });

  it("stops the composed dashboard exactly once and waits for that stop before returning", async () => {
    const signals = signalSeamFake();
    let stops = 0;
    let finishStop: (() => void) | undefined;
    const stopFinished = new Promise<void>((resolve) => {
      finishStop = resolve;
    });
    let lifecycleSettled = false;
    const lifecycle = startRebuildRuntime_m0({
      isolation: rebuildRuntimeIsolation,
      args: ["dashboard"],
      write: () => undefined,
      signals: signals.seam,
      dashboard: (isolation) => Promise.resolve({
        port: isolation.backendPort,
        stop: () => {
          stops += 1;
          return stopFinished;
        },
      }),
    });
    const observed = lifecycle.then(() => {
      lifecycleSettled = true;
    });
    await settleEventLoop();
    assert.equal(signals.counts.subscriptions, 1);

    signals.emit("SIGINT");
    signals.emit("SIGTERM");
    await settleEventLoop();
    assert.equal(stops, 1);
    assert.equal(lifecycleSettled, false, "the lifecycle must stay pending until stop() settles");
    assert.equal(signals.counts.disposals, 0, "listeners must outlive the in-flight stop");

    assert.ok(finishStop);
    finishStop();
    await observed;
    assert.equal(lifecycleSettled, true);
    assert.equal(stops, 1);
    assert.equal(signals.counts.disposals, 1);
  });

  it("propagates a failing dashboard stop instead of returning as if it drained", async () => {
    const signals = signalSeamFake();
    const lifecycle = startRebuildRuntime_m0({
      isolation: rebuildRuntimeIsolation,
      args: ["dashboard"],
      write: () => undefined,
      signals: signals.seam,
      dashboard: (isolation) => Promise.resolve({
        port: isolation.backendPort,
        stop: () => Promise.reject(new Error("graceful-drain authority backup failed")),
      }),
    });
    await settleEventLoop();
    signals.emit("SIGTERM");
    await assert.rejects(lifecycle, /graceful-drain authority backup failed/);
    assert.equal(signals.counts.disposals, 1, "a failed stop still removes its signal listeners");
  });

  it.each([
    { signal: "SIGINT", title: "keeps the real SIGINT listener subscribed across the drain and absorbs a second Ctrl+C" },
    { signal: "SIGTERM", title: "keeps the real SIGTERM listener subscribed across the drain and disposes both afterwards" },
  ] as const)("$title", async ({ signal }) => {
    assertNoProcessSignalListeners();
    let stops = 0;
    let finishStop: (() => void) | undefined;
    const stopFinished = new Promise<void>((resolve) => {
      finishStop = resolve;
    });
    let lifecycleSettled = false;
    try {
      const lifecycle = startRebuildRuntime_m0({
        isolation: rebuildRuntimeIsolation,
        args: ["dashboard"],
        write: () => undefined,
        dashboard: (isolation) => Promise.resolve({
          port: isolation.backendPort,
          stop: () => {
            stops += 1;
            return stopFinished;
          },
        }),
      });
      const observed = lifecycle.then(() => {
        lifecycleSettled = true;
      });
      await settleEventLoop();
      if (signal === "SIGINT") {
        assert.equal(process.listenerCount("SIGINT"), 1, "the running dashboard owns exactly one SIGINT listener");
        assert.equal(process.listenerCount("SIGTERM"), 1, "the running dashboard owns exactly one SIGTERM listener");

        process.emit("SIGINT");
        await settleEventLoop();
        assert.equal(stops, 1);
        assert.equal(lifecycleSettled, false, "the lifecycle must stay pending until stop() settles");
        assert.equal(
          process.listenerCount("SIGINT"),
          1,
          "SIGINT must stay subscribed across the drain; zero listeners restores Node's default terminate mid-stop()",
        );

        process.emit("SIGINT");
        await settleEventLoop();
        assert.equal(stops, 1, "the second Ctrl+C is absorbed by the still-subscribed listener, never a second stop");
        assert.equal(lifecycleSettled, false);
      } else {
        process.emit("SIGTERM");
        await settleEventLoop();
        assert.equal(stops, 1, "a supervisor's SIGTERM stops the composed runtime exactly like Ctrl+C");
        assert.equal(lifecycleSettled, false);
        assert.equal(
          process.listenerCount("SIGTERM"),
          1,
          "SIGTERM must stay subscribed across the drain; zero listeners restores Node's default terminate mid-stop()",
        );
      }

      assert.ok(finishStop);
      finishStop();
      await observed;
      if (signal === "SIGINT") {
        assert.equal(stops, 1);
        assert.equal(process.listenerCount("SIGINT"), 0, "the disposer removes both listeners once the stop settled");
        assert.equal(process.listenerCount("SIGTERM"), 0);
      } else {
        assert.equal(lifecycleSettled, true);
        assert.equal(process.listenerCount("SIGINT"), 0);
        assert.equal(process.listenerCount("SIGTERM"), 0);
      }
    } finally {
      process.removeAllListeners("SIGINT");
      process.removeAllListeners("SIGTERM");
    }
  });
});

it("propagates the actual replacement-owner lifetime failure and awaits its stop before releasing signals", async () => {
  const primary = new Error("replacement lifetime failed");
  let fail: ((error: Error) => void) | undefined;
  const failure = new Promise<never>((_resolve, reject) => { fail = reject; });
  const events: string[] = [];
  await assert.rejects(startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: ["dashboard"], write: () => undefined,
    dashboard: async () => ({ port: 3938, failure, stop: async () => { events.push("stop"); } }),
    signals: { subscribe: () => () => { events.push("dispose"); } },
    dashboardReady: () => { assert.ok(fail); fail(primary); },
  }), error => error === primary);
  assert.deepEqual(events, ["stop", "dispose"]);
});

it("retains both replacement-owner lifetime and stop failures with the original failure first", async () => {
  const primary = new Error("replacement lifetime failed"), cleanup = new Error("replacement closure unproved");
  let fail: ((error: Error) => void) | undefined;
  const failure = new Promise<never>((_resolve, reject) => { fail = reject; });
  let disposed = false;
  await assert.rejects(startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: ["dashboard"], write: () => undefined,
    dashboard: async () => ({ port: 3938, failure, stop: async () => { throw cleanup; } }),
    signals: { subscribe: () => () => { disposed = true; } },
    dashboardReady: () => { assert.ok(fail); fail(primary); },
  }), error => {
    assert.ok(error instanceof AggregateError); assert.deepEqual(error.errors, [primary, cleanup]); assert.equal(error.cause, primary); return true;
  });
  assert.equal(disposed, true);
});

it("composes no dashboard owner if real shutdown subscription fails", async () => {
  const primary = new Error("signal subscription failed");
  let composed = false;
  await assert.rejects(startRebuildRuntime_m0({ isolation: rebuildRuntimeIsolation, args: ["dashboard"], write: () => undefined,
    dashboard: async () => { composed = true; return { port: 3938, stop: async () => undefined }; },
    signals: { subscribe: () => { throw primary; } },
  }), error => error === primary);
  assert.equal(composed, false);
});
