import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { describe, it } from "vitest";
import { createPreflightAuthority, PreflightRerunCommandRequestSchema, PreflightRerunCommandResultSchema, requiredPreflightChecks, type PreflightDeadlineScheduler } from "../../../src/models/preflight/preflight.js";
import { PREFLIGHT_CHECKS, PreflightCheckIdSchema } from "../../../src/models/runtime/runtime-dependencies.js";
import { manualClock } from "../../../src/rules/time/clock.js";

const CLOCK = manualClock(new Date("2026-08-10T12:00:00-07:00"));
const CONFIG_FINGERPRINT = "a".repeat(64);
const DESCRIPTOR_FINGERPRINT = "b".repeat(64);
const NEVER_DEADLINE_SCHEDULER: PreflightDeadlineScheduler = Object.freeze({
  schedule: () => Object.freeze({ cancel: (): void => undefined }),
});

describe("preflight rerun commands", () => {
  it("produces the exact registered dashboard report through the rerun authority", async () => {
    const expectedChecks = [
      "runtime.compatibility",
      "config.valid",
      "filesystem.health",
      "authority.health",
      "ports.available",
      "provider.nominatim",
    ] as const;
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["dashboard.serve", "provider.nominatim"],
      runners: expectedChecks.map((check) => ({
        check: PreflightCheckIdSchema.parse(check),
        kind: PREFLIGHT_CHECKS.find((candidate) => candidate.id === check)?.runner ?? "pure",
        async run() {
          return check === "provider.nominatim"
            ? { check, state: "unhealthy" as const, summary: "Nominatim provider unavailable", impact: "operator review required" }
            : { check, state: "healthy" as const, summary: `${check} healthy` };
        },
      })),
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });

    const result = await authority.execute({
      commandId: "00000000-0000-4000-8000-000000000001",
      requestedAt: "2026-08-10T19:00:00.000Z",
      requestedBy: "local-operator",
      source: "settings-surface",
      type: "rerun-preflight",
      target: { expectedConfigFingerprint: CONFIG_FINGERPRINT },
    }, new AbortController().signal);

    assert.deepEqual(PreflightRerunCommandResultSchema.parse(result), {
      state: "completed",
      commandId: "00000000-0000-4000-8000-000000000001",
      report: {
        configFingerprint: CONFIG_FINGERPRINT,
        descriptorFingerprint: undefined,
        checkedAt: "2026-08-10T19:00:00.000Z",
        requestedCapabilities: ["dashboard.serve", "provider.nominatim"],
        results: [
          { status: "pass", check: "runtime.compatibility", summary: "runtime.compatibility healthy" },
          { status: "pass", check: "config.valid", summary: "config.valid healthy" },
          { status: "pass", check: "filesystem.health", summary: "filesystem.health healthy" },
          { status: "pass", check: "authority.health", summary: "authority.health healthy" },
          { status: "pass", check: "ports.available", summary: "ports.available healthy" },
          {
            status: "warning",
            check: "provider.nominatim",
            summary: "Nominatim provider unavailable",
            impact: "operator review required",
            remediation: "configure a registered provider cell or leave the optional capability unavailable",
          },
        ],
      },
    });
  });

  it("retains the exact completed report for bootstrap readback", async () => {
    const selected = requiredPreflightChecks(["dashboard.serve"]);
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["dashboard.serve"],
      runners: selected.map((check) => ({
        check,
        kind: PREFLIGHT_CHECKS.find((candidate) => candidate.id === check)?.runner ?? "pure",
        async run() {
          return { check, state: "healthy" as const, summary: `${check} healthy` };
        },
      })),
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });
    const result = await authority.execute({
      commandId: "00000000-0000-4000-8000-000000000002",
      requestedAt: "2026-08-10T19:00:00.000Z",
      requestedBy: "local-operator",
      source: "settings-surface",
      type: "rerun-preflight",
      target: { expectedConfigFingerprint: CONFIG_FINGERPRINT },
    }, new AbortController().signal);

    assert.deepEqual(authority.readLatest(), result.report);
  });

  it("replays one exact rerun command and refuses divergent command-id reuse", async () => {
    const selected = requiredPreflightChecks(["dashboard.serve"]);
    let executions = 0;
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["dashboard.serve"],
      runners: selected.map((check) => ({
        check,
        kind: PREFLIGHT_CHECKS.find((candidate) => candidate.id === check)?.runner ?? "pure",
        async run() {
          executions += 1;
          return { check, state: "healthy" as const, summary: `${check} healthy` };
        },
      })),
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });
    const command = {
      commandId: "00000000-0000-4000-8000-000000000003",
      requestedAt: "2026-08-10T19:00:00.000Z",
      requestedBy: "local-operator",
      source: "settings-surface",
      type: "rerun-preflight",
      target: { expectedConfigFingerprint: CONFIG_FINGERPRINT },
    } as const;

    const first = await authority.execute(command, new AbortController().signal);
    const replay = await authority.execute(command, new AbortController().signal);

    assert.deepEqual(replay, first);
    assert.equal(executions, selected.length);
    await assert.rejects(
      authority.execute({ ...command, requestedAt: "2026-08-10T19:00:01.000Z" }, new AbortController().signal),
      /command .* was replayed with a divergent request/,
    );
  });

  it("replays a failed command identity without running its detector again", async () => {
    let executions = 0;
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["provider.census"],
      runners: [{
        check: PreflightCheckIdSchema.parse("provider.census"),
        kind: PREFLIGHT_CHECKS.find(({ id }) => id === "provider.census")?.runner ?? "pure",
        async run() {
          executions += 1;
          throw new Error("injected preflight failure");
        },
      }],
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });
    const command = {
      commandId: "00000000-0000-4000-8000-000000000004",
      requestedAt: "2026-08-10T19:00:00.000Z",
      requestedBy: "local-operator",
      source: "settings-surface",
      type: "rerun-preflight",
      target: { expectedConfigFingerprint: CONFIG_FINGERPRINT },
    } as const;

    await assert.rejects(authority.execute(command, new AbortController().signal), /injected preflight failure/);
    await assert.rejects(authority.execute(command, new AbortController().signal), /injected preflight failure/);
    assert.equal(executions, 1);
  });

  it("releases only the oldest settled replay to admit another rerun", async () => {
    let executions = 0;
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["provider.census"],
      runners: [{
        check: PreflightCheckIdSchema.parse("provider.census"),
        kind: PREFLIGHT_CHECKS.find(({ id }) => id === "provider.census")?.runner ?? "pure",
        async run() {
          executions += 1;
          return { check: "provider.census" as const, state: "healthy" as const, summary: "provider healthy" };
        },
      }],
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });
    const command = (index: number) => ({
      commandId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      requestedAt: "2026-08-10T19:00:00.000Z",
      requestedBy: "local-operator",
      source: "settings-surface",
      type: "rerun-preflight",
      target: { expectedConfigFingerprint: CONFIG_FINGERPRINT },
    } as const);
    let first: Awaited<ReturnType<typeof authority.execute>> | undefined;
    for (let index = 1000; index < 1256; index += 1) {
      const result = await authority.execute(command(index), new AbortController().signal);
      if (index === 1000) first = result;
    }

    assert.deepEqual(await authority.execute(command(1000), new AbortController().signal), first);
    assert.equal(executions, 256);

    const next = await authority.execute(command(1256), new AbortController().signal);
    assert.equal(next.commandId, command(1256).commandId);
    assert.deepEqual(await authority.execute(command(1256), new AbortController().signal), next);
    await authority.execute(command(1001), new AbortController().signal);
    assert.equal(executions, 257);

    await authority.execute(command(1000), new AbortController().signal);
    assert.equal(executions, 258);
  });

  it("reruns the exact selected registry and serves the completed report as its readback", async () => {
    const requestedCapabilities = ["dashboard.serve"] as const;
    const selected = requiredPreflightChecks(requestedCapabilities);
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      descriptorFingerprint: DESCRIPTOR_FINGERPRINT,
      requestedCapabilities,
      runners: selected.map((check) => ({
        check,
        kind: PREFLIGHT_CHECKS.find(({ id }) => id === check)?.runner ?? "pure",
        async run() {
          return { check, state: "healthy" as const, summary: `${check} observed healthy` };
        },
      })),
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });

    const result = await authority.execute({
      commandId: "00000000-0000-4000-8000-000000000001",
      requestedAt: "2026-08-10T19:00:00.000Z",
      requestedBy: "local-operator",
      source: "settings-surface",
      type: "rerun-preflight",
      target: {
        expectedConfigFingerprint: CONFIG_FINGERPRINT,
        expectedDescriptorFingerprint: DESCRIPTOR_FINGERPRINT,
      },
    }, new AbortController().signal);

    assert.equal(PreflightRerunCommandResultSchema.safeParse(result).success, true);
    assert.equal(PreflightRerunCommandRequestSchema.safeParse({
      commandId: "00000000-0000-4000-8000-000000000001",
      requestedAt: "2026-08-10T19:00:00.000Z",
      requestedBy: "local-operator",
      source: "settings-surface",
      type: "rerun-preflight",
      target: {
        expectedConfigFingerprint: CONFIG_FINGERPRINT,
        expectedDescriptorFingerprint: DESCRIPTOR_FINGERPRINT,
      },
      unexpectedBoundaryKey: true,
    }).success, false);
    assert.equal(PreflightRerunCommandResultSchema.safeParse({ ...result, unexpectedBoundaryKey: true }).success, false);
    assert.deepEqual(result.report.results.map(({ check }) => check), selected);
    assert.deepEqual(authority.readLatest(), result.report);
    await assert.rejects(authority.execute({
      commandId: "00000000-0000-4000-8000-000000000002",
      requestedAt: "2026-08-10T19:00:01.000Z",
      requestedBy: "local-operator",
      source: "settings-surface",
      type: "rerun-preflight",
      target: {
        expectedConfigFingerprint: CONFIG_FINGERPRINT,
        expectedDescriptorFingerprint: "c".repeat(64),
      },
    }, new AbortController().signal), /expected descriptor/);
  });

  it("coalesces an identical in-flight command replay into one registry execution", async () => {
    const requestedCapabilities = ["dashboard.serve"] as const;
    const selected = requiredPreflightChecks(requestedCapabilities);
    const began = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      descriptorFingerprint: DESCRIPTOR_FINGERPRINT,
      requestedCapabilities,
      runners: selected.map((check) => ({
        check,
        kind: PREFLIGHT_CHECKS.find(({ id }) => id === check)?.runner ?? "pure",
        async run() {
          calls += 1;
          began.resolve();
          await release.promise;
          return { check, state: "healthy" as const, summary: `${check} observed healthy` };
        },
      })),
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });
    const command = {
      commandId: "00000000-0000-4000-8000-000000000003",
      requestedAt: "2026-08-10T19:00:02.000Z",
      requestedBy: "local-operator",
      source: "settings-surface",
      type: "rerun-preflight",
      target: {
        expectedConfigFingerprint: CONFIG_FINGERPRINT,
        expectedDescriptorFingerprint: DESCRIPTOR_FINGERPRINT,
      },
    };

    const first = authority.execute(command, new AbortController().signal);
    await began.promise;
    const replay = authority.execute(command, new AbortController().signal);
    await assert.rejects(authority.execute({
      ...command,
      requestedAt: "2026-08-10T19:00:03.000Z",
    }, new AbortController().signal), /replayed with a divergent request/);
    release.resolve();

    assert.deepEqual(await replay, await first);
    assert.equal(calls, selected.length);
  });

  it("rejects a distinct rerun at full active capacity while coalescing an admitted replay", async () => {
    const activeLimit = 256;
    const check = PreflightCheckIdSchema.parse("provider.census");
    const detector = PREFLIGHT_CHECKS.find(({ id }) => id === check);
    assert.ok(detector);
    const began = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let executions = 0;
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["provider.census"],
      runners: [{
        check,
        kind: detector.runner,
        async run() {
          executions += 1;
          began.resolve();
          await release.promise;
          return { check, state: "healthy", summary: "provider healthy" };
        },
      }],
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });
    const { signal } = new AbortController();
    const execute = (index: number) => authority.execute({
      commandId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      requestedAt: "2026-08-10T19:00:00.000Z",
      requestedBy: "local-operator",
      source: "settings-surface",
      type: "rerun-preflight",
      target: { expectedConfigFingerprint: CONFIG_FINGERPRINT },
    }, signal);
    const first = execute(0);
    const pending = [first];
    try {
      await Promise.race([began.promise, first]);
      for (let index = 1; index < activeLimit; index += 1) pending.push(execute(index));
      const overflow = execute(activeLimit);
      const replay = execute(0);
      pending.push(overflow, replay);
      const settlements = Promise.allSettled(pending);
      const refusal = await Promise.race([overflow.then(undefined, (error: unknown) => error), setImmediate()]);
      assert.ok(refusal instanceof Error);
      assert.equal(refusal.message, "preflight command capacity is occupied by active reruns");
      assert.equal(executions, 1);

      release.resolve();
      assert.deepEqual(await replay, await first);
      assert.equal((await settlements).filter(({ status }) => status === "fulfilled").length, activeLimit + 1);
      assert.equal(executions, activeLimit);
    } finally {
      release.resolve();
      await Promise.allSettled(pending);
    }
  });
});
