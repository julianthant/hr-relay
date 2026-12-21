import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StartCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { installCheckout } from "../../support/fixtures/release/production.js";
import { workspaceProof } from "../../../scripts/release/production-session.js";
import { probeCheckoutBrowser, probeProductionDashboard, probeProductionPersonLookup } from "../../../scripts/release/production-smoke.js";

const chromium = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock("playwright", () => ({ chromium }));

const origin = "http://127.0.0.1:3938";
const opening = { state: "active", profileId: "11111111-1111-4111-8111-111111111111", epoch: 1, duoState: "ready" };
const proof = workspaceProof(opening);
const root = `${origin}/`;
const target = { tag: "v2026.11.30", commit: "a".repeat(40) };
const tooling = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const privateDiagnostic = "private\ndiagnostic";
const temporaries: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-smoke-test-"));
  temporaries.push(directory);
  return directory;
}

function releaseCheckout(output: string, status = 0) {
  return installCheckout(temporary(), output, status);
}

function production(checkout = releaseCheckout(`passed ${proof}\n`), gitOverrides: ReadonlyMap<string, string> = new Map()) {
  const report = vi.fn();
  const waitForReady = vi.fn(async () => ({ pid: "4321", proof }));
  const input = {
    checkout, origin, target, waitForReady,
    checkLookupSubject: async () => ({ exitCode: 0 as const, output: "" }),
    assertListener: vi.fn(),
    git: vi.fn((...args: string[]) => {
      const command = args.join(" ");
      const override = gitOverrides.get(command);
      if (override !== undefined) return override;
      if (command === "rev-parse --abbrev-ref HEAD") return "HEAD";
      if (command === "rev-parse HEAD" || command === `rev-parse refs/tags/${target.tag}^{commit}`) return target.commit;
      throw new Error("Unexpected Git command");
    }),
    stop: vi.fn(async () => {}),
  };
  return { input, report };
}

function browser(states: readonly unknown[] = [opening]) {
  const visible = vi.fn(async () => {});
  const getWorkspace = vi.fn(() => ({ waitFor: visible }));
  const navigation = (status: number, url: string, redirected = false) => ({
    status: () => status, url: () => url, request: () => ({ redirectedFrom: () => redirected ? {} : null }),
  });
  const frame = {};
  const responses = states.map(state => ({
    ...navigation(200, origin + "/api/v1/profile/state"), frame: () => frame, json: async () => state,
  }));
  let observe: (response: typeof responses[number]) => void;
  const on = (event: string, listener: typeof observe) => {
    expect(event).toBe("response");
    observe = listener;
  };
  const goto = vi.fn(async () => {
    responses.forEach(response => observe(response));
    return navigation(200, root);
  });
  const context = {
    route: vi.fn(async () => {}),
    newPage: vi.fn(async () => ({ on, mainFrame: () => frame, goto, getByRole: getWorkspace, url: () => root })),
  };
  const instance = {
    newContext: vi.fn(async () => context),
    close: vi.fn(async () => {}),
  };
  chromium.launch.mockReset().mockResolvedValue(instance);
  return { instance, goto, getWorkspace, navigation, visible };
}

describe("production dashboard smoke", () => {
  it("refuses blocked lookup test data before startup or the checkout browser probe", async () => {
    const { input, report } = production();
    const checkLookupSubject = vi.fn(async () => ({ exitCode: 1 as const, output: privateDiagnostic }));

    await expect(probeProductionDashboard({ ...input, checkLookupSubject }, report))
      .rejects.toThrow(/^Production dashboard smoke failed at Person Lookup test-data check\.$/u);
    expect(checkLookupSubject).toHaveBeenCalledOnce();
    expect(input.waitForReady).not.toHaveBeenCalled();
    expect(input.assertListener).not.toHaveBeenCalled();
    expect(input.git).not.toHaveBeenCalled();
    expect(() => readFileSync(join(input.checkout, "invocation"))).toThrow();
    expect(report).not.toHaveBeenCalled();
  });

  it("passes when the release checkout's own install probes the owned dashboard", async () => {
    const { input, report } = production();

    await probeProductionDashboard(input, report);

    expect(readFileSync(join(input.checkout, "invocation"), "utf8"))
      .toBe([input.checkout, join(input.checkout, "scripts", "release", "production-smoke.ts"), origin, ""].join("\n"));
    expect(input.assertListener.mock.calls).toEqual([["4321"], ["4321"]]);
    expect(input.assertListener).toHaveBeenCalledBefore(report);
    expect(report).toHaveBeenCalledExactlyOnceWith("Production dashboard smoke passed (no updater in this build).");
    expect(input.stop).not.toHaveBeenCalled();
  });

  it("validates the same spawned listener before and after the checkout browser probe", async () => {
    const { input, report } = production();
    const invocation = join(input.checkout, "invocation");
    const checks: { pid: string; invoked: boolean }[] = [];
    input.assertListener.mockImplementation((pid: string) => {
      checks.push({ pid, invoked: existsSync(invocation) });
    });

    await probeProductionDashboard(input, report);

    expect(checks).toEqual([{ pid: "4321", invoked: false }, { pid: "4321", invoked: true }]);
  });

  it("fails instead of probing with the tooling checkout when the release checkout has no install", async () => {
    const checkout = temporary();
    const { input, report } = production(checkout);

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at release checkout probe\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("waits for shutdown after dashboard startup fails and suppresses the raw diagnostic", async () => {
    const { input, report } = production();
    const shutdown = Promise.withResolvers<void>();
    input.waitForReady.mockRejectedValue(new Error(privateDiagnostic));
    input.stop.mockReturnValue(shutdown.promise);

    const failure = expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at dashboard startup\.$/u);
    await vi.waitFor(() => expect(input.stop).toHaveBeenCalledOnce());
    expect(report).not.toHaveBeenCalled();
    shutdown.resolve();
    await failure;
  });

  it.each([
    ["attached HEAD", "rev-parse --abbrev-ref HEAD", "main"],
    ["HEAD at a different commit", "rev-parse HEAD", "b".repeat(40)],
    ["a tag at a different commit", `rev-parse refs/tags/${target.tag}^{commit}`, "b".repeat(40)],
  ])("stops the dashboard for %s", async (_problem, command, answer) => {
    const checkout = releaseCheckout("passed\n");
    const { input, report } = production(checkout, new Map([[command, answer]]));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow("failed at release checkout.");
    expect(input.stop).toHaveBeenCalledOnce();
    expect(() => readFileSync(join(checkout, "invocation"))).toThrow();
    expect(report).not.toHaveBeenCalled();
  });

  it.each(["Fast Duo files", "full Chromium launch", "workspace", "full Chromium shutdown"])("stops the dashboard when the release checkout fails at %s", async (check) => {
    const { input, report } = production(releaseCheckout(`failed: ${check}\n`, 1));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(new RegExp(`^Production dashboard smoke failed at ${check}\\.$`, "u"));
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it.each([
    { problem: "exits non-zero after claiming a pass", output: `passed ${proof}\n`, status: 1 },
    { problem: "prints an unknown verdict", output: `${privateDiagnostic}\n`, status: 0 },
  ])("stops the dashboard when the release checkout probe $problem", async ({ output, status }) => {
    const { input, report } = production(releaseCheckout(output, status));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at release checkout probe\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("stops the spawned dashboard if its listener changes during the smoke", async () => {
    const { input, report } = production();
    input.assertListener.mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error(privateDiagnostic); });

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at spawned listener\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("stops an interrupted startup before entering the checkout probe", async () => {
    const { input, report } = production();
    const abort = new AbortController();
    input.waitForReady.mockImplementationOnce(async () => {
      abort.abort(new Error("Interrupted release."));
      return { pid: "4321", proof };
    });
    await expect(probeProductionDashboard({ ...input, signal: abort.signal }, report)).rejects.toThrow("Interrupted release.");
    expect(input.stop).toHaveBeenCalledOnce();
    expect(input.assertListener).not.toHaveBeenCalled();
    expect(() => readFileSync(join(input.checkout, "invocation"))).toThrow();
    expect(report).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed shutdown without exposing its diagnostic", async () => {
    const { input, report } = production();
    input.waitForReady.mockRejectedValue(new Error(privateDiagnostic));
    input.stop.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at dashboard startup\. Dashboard shutdown could not be confirmed\.$/u);
    expect(report).not.toHaveBeenCalled();
  });
});

describe("production Person Lookup", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const planId = "22222222-2222-4222-8222-222222222222";
  const zeroCounts = { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 };
  const absent = { state: "absent", reason: "seeded fixture" };
  const finished = {
    runId, workflowId: "person-lookup", state: "terminal", outcome: { state: "present", value: "done" },
    dryRun: false, writeSafetyCounts: zeroCounts,
    traceId: "pl-123456-1111", attempt: 1, resolvedInstance: {}, omittedSteps: [], timeline: [],
    reuse: [], subjectBindings: [], failure: absent, lastSuccessfulAction: absent, openGate: absent,
    openDependency: absent, commandHistory: absent, notifications: absent, writes: [], receipt: absent, nextSafeAction: "None.",
  };

  function dashboard(explain: unknown) {
    const fingerprint = "a".repeat(64);
    const plan = {
      workflowId: "person-lookup", wireVersion: 1, startPlanId: planId, expectedVersion: 1,
      expiresAt: "2026-12-02T16:40:00.000Z", dryRun: false, priority: "interactive", plannedBy: "local-operator",
      configSnapshotId: planId, refused: [], planned: [{ logicalKey: "item", title: "Protected test subject", matchKey: "protected-input" }],
      fingerprints: { descriptorFingerprint: fingerprint, configFingerprint: fingerprint, ingressSchemaHash: fingerprint,
        canonicalInputSchemaHash: fingerprint, inputFingerprint: fingerprint },
    };
    return vi.fn(async (path: string, body?: string) => {
      if (path === "/api/v1/start-plans") {
        expect(JSON.parse(body ?? "")).toEqual({ workflowId: "person-lookup", testSubject: "person-lookup-canary", submissions: [{}], dryRun: false });
        return Response.json(plan);
      }
      if (path === "/api/v1/commands") {
        const command = StartCommandRequestSchema.parse(JSON.parse(body ?? ""));
        expect(command.target).toEqual({ workflowId: "person-lookup", startPlanId: planId, expectedVersion: 1 });
        expect(command.payload).toEqual(plan.fingerprints);
        return Response.json({ commandId: command.commandId, state: "applied", affectedTargets: [{ family: "run", runId }] });
      }
      expect(path).toBe(`/api/v1/runs/${runId}/explain`);
      return Response.json(explain);
    });
  }

  it("starts one ordinary lookup and passes its terminal run with zero writes", async () => {
    const query = dashboard(finished);

    await expect(probeProductionPersonLookup(query)).resolves.toBeUndefined();
    expect(query.mock.calls.map(([path]) => path))
      .toEqual(["/api/v1/start-plans", "/api/v1/commands", `/api/v1/runs/${runId}/explain`]);
  });

  it("binds the fixed lookup plan, start and terminal evidence to the confirmed workspace", async () => {
    const { openProductionSession } = await import("../../../scripts/release/production-session.js");
    const query = dashboard(finished);
    const active = { state: "active", profileId: planId, epoch: 2, duoState: "ready" };
    const session = "active." + "c".repeat(64);
    const send = vi.fn(async (url: string, init: RequestInit) => {
      expect(new URL(url).origin).toBe(origin);
      expect(new Headers(init.headers).get("origin")).toBe(origin);
      expect(new Headers(init.headers).get("x-relay-session")).toBe(session);
      return query(new URL(url).pathname, typeof init.body === "string" ? init.body : undefined);
    });
    send.mockResolvedValueOnce(Response.json({ kind: "installed", profile: "production" }))
      .mockResolvedValueOnce(Response.json(active, { headers: { "x-relay-session": session } }))
      .mockResolvedValueOnce(Response.json(active));
    vi.stubGlobal("fetch", send);
    const client = await openProductionSession(vi.fn());
    await probeProductionPersonLookup(client.query);
    expect(query).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledTimes(6);
  });

  it("rejects an accepted response without a completed lookup read", async () => {
    const query = dashboard(finished);
    await expect(probeProductionPersonLookup(async (path, body) => {
      const response = await query(path, body);
      return path.endsWith("/explain") ? Response.json(finished, { status: 202 }) : response;
    })).rejects.toThrow("failed at Person Lookup run evidence.");
  });

  it.each(Object.keys(zeroCounts))("fails a finished lookup with a nonzero %s count", async (key) => {
    const query = dashboard({ ...finished, writeSafetyCounts: { ...zeroCounts, [key]: 1 } });
    await expect(probeProductionPersonLookup(query)).rejects.toThrow("failed at Person Lookup write safety.");
  });

  it.each([
    ["wrong workflow", { workflowId: "work-study" }],
    ["wrong run", { runId: planId }],
    ["dry-run mode", { dryRun: true }],
  ])("refuses an explain view for the %s", async (_case, change) => {
    await expect(probeProductionPersonLookup(dashboard({ ...finished, ...change })))
      .rejects.toThrow("failed at Person Lookup run evidence.");
  });

  it("rejects a terminal failure even when it contains no writes", async () => {
    const query = dashboard({ ...finished, outcome: { state: "present", value: "failed" } });
    await expect(probeProductionPersonLookup(query)).rejects.toThrow("failed at Person Lookup terminal outcome.");
  });
});

describe("release checkout browser probe", () => {
  it("stages Fast Duo files, then renders the workspace in full Chromium", async () => {
    const { instance, goto, getWorkspace, visible } = browser();

    await expect(probeCheckoutBrowser(tooling, origin)).resolves.toBe(proof);

    expect(chromium.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: "chromium", headless: true }));
    expect(goto).toHaveBeenCalledExactlyOnceWith(root, expect.anything());
    expect(getWorkspace).toHaveBeenCalledExactlyOnceWith("complementary", { name: "Workspace", exact: true });
    expect(visible).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "visible" }));
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it.each([
    { problem: "missing", states: [] },
    { problem: "inactive", states: [{ state: "signed-out" }] },
    { problem: "inconsistent", states: [opening, { ...opening, epoch: 2 }] },
  ])("rejects a visible workspace with $problem opening evidence", async ({ states }) => {
    const { instance, visible } = browser(states);
    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow("failed at workspace.");
    expect(visible).toHaveBeenCalledOnce();
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it.each(["workflow-manifest.json", "relay-manifest.json"])("fails at Fast Duo files when %s is missing", async (manifest) => {
    browser();
    const incomplete = temporary();
    cpSync(join(tooling, "fast-duo"), join(incomplete, "fast-duo"), {
      recursive: true,
      filter: source => basename(source) !== "node_modules" && basename(source) !== manifest,
    });

    await expect(probeCheckoutBrowser(incomplete, origin)).rejects.toThrow(/^Production dashboard smoke failed at Fast Duo files\.$/u);
    expect(chromium.launch).not.toHaveBeenCalled();
  });

  it("fails if full Chromium cannot launch", async () => {
    browser();
    chromium.launch.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at full Chromium launch\.$/u);
  });

  it.each([
    { problem: "returns an error", status: 503, url: root, redirected: false },
    { problem: "redirects elsewhere", status: 200, url: `${origin}/other`, redirected: false },
    { problem: "redirects back", status: 200, url: root, redirected: true },
  ])("closes Chromium if the workspace $problem", async ({ status, url, redirected }) => {
    const { instance, goto, visible, navigation } = browser();
    goto.mockResolvedValue(navigation(status, url, redirected));

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at workspace\.$/u);
    expect(visible).not.toHaveBeenCalled();
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it("fails if the page loads without a visible workspace", async () => {
    const { instance, visible } = browser();
    visible.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at workspace\.$/u);
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it("refuses a different loopback origin before launching Chromium", async () => {
    browser();
    await expect(probeCheckoutBrowser(tooling, "http://127.0.0.1:3940")).rejects.toThrow("failed at workspace.");
    expect(chromium.launch).not.toHaveBeenCalled();
  });

  it("fails if Chromium cannot shut down", async () => {
    const { instance } = browser();
    instance.close.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at full Chromium shutdown\.$/u);
  });
});
