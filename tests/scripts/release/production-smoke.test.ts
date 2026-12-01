import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeCheckoutBrowser, probeProductionDashboard } from "../../../scripts/release/production-smoke.js";

const chromium = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock("playwright", () => ({ chromium }));

const origin = "http://127.0.0.1:3938";
const signIn = `${origin}/?onboarding=login`;
const target = { tag: "v2026.11.30", commit: "a".repeat(40) };
const tooling = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const privateDiagnostic = "private\ndiagnostic";
const temporaries: string[] = [];

afterEach(() => {
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-smoke-test-"));
  temporaries.push(directory);
  return directory;
}

/** A production checkout with its own install, separate from the tooling checkout running the release. */
function releaseCheckout(output: string, status = 0): string {
  const checkout = temporary();
  const bin = join(checkout, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  const tsx = join(bin, "tsx");
  writeFileSync(tsx, `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > "${join(checkout, "invocation")}"\nprintf '${output.replaceAll("\n", "\\n")}'\nexit ${String(status)}\n`);
  chmodSync(tsx, 0o755);
  return checkout;
}

function production(checkout = releaseCheckout("passed\n"), gitOverrides: ReadonlyMap<string, string> = new Map()) {
  const report = vi.fn();
  const input = {
    checkout, origin, target,
    waitForSignedOut: vi.fn(async () => "4321"),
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

function browser() {
  const heading = vi.fn(async () => {});
  const getByRole = vi.fn(() => ({ waitFor: heading }));
  const goto = vi.fn(async (): Promise<{ ok: () => boolean; url: () => string }> => ({ ok: () => true, url: () => signIn }));
  const context = {
    route: vi.fn(async () => {}),
    newPage: vi.fn(async () => ({ goto, getByRole })),
  };
  const instance = {
    newContext: vi.fn(async () => context),
    close: vi.fn(async () => {}),
  };
  chromium.launch.mockReset().mockResolvedValue(instance);
  return { instance, goto, getByRole, heading };
}

describe("production dashboard smoke", () => {
  it("passes when the release checkout's own install probes the owned signed-out dashboard", async () => {
    const { input, report } = production();

    await probeProductionDashboard(input, report);

    expect(readFileSync(join(input.checkout, "invocation"), "utf8"))
      .toBe([input.checkout, join(input.checkout, "scripts", "release", "production-smoke.ts"), origin, ""].join("\n"));
    expect(input.assertListener).toHaveBeenCalledExactlyOnceWith("4321");
    expect(input.assertListener).toHaveBeenCalledBefore(report);
    expect(report).toHaveBeenCalledExactlyOnceWith("Production dashboard smoke passed (no updater in this build).");
    expect(input.stop).not.toHaveBeenCalled();
  });

  it("fails instead of probing with the tooling checkout when the release checkout has no install", async () => {
    const checkout = temporary();
    const { input, report } = production(checkout);

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at release checkout probe\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("waits for shutdown after signed-out startup fails and suppresses the raw diagnostic", async () => {
    const { input, report } = production();
    const shutdown = Promise.withResolvers<void>();
    input.waitForSignedOut.mockRejectedValue(new Error(privateDiagnostic));
    input.stop.mockReturnValue(shutdown.promise);

    const failure = expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at signed-out startup\.$/u);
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

  it.each(["Fast Duo files", "full Chromium launch", "sign-in route", "full Chromium shutdown"])("stops the dashboard when the release checkout fails at %s", async (check) => {
    const { input, report } = production(releaseCheckout(`failed: ${check}\n`, 1));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(new RegExp(`^Production dashboard smoke failed at ${check}\\.$`, "u"));
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it.each([
    { problem: "exits non-zero after claiming a pass", output: "passed\n", status: 1 },
    { problem: "prints an unknown verdict", output: `${privateDiagnostic}\n`, status: 0 },
  ])("stops the dashboard when the release checkout probe $problem", async ({ output, status }) => {
    const { input, report } = production(releaseCheckout(output, status));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at release checkout probe\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("stops the spawned dashboard if its listener changes during the smoke", async () => {
    const { input, report } = production();
    input.assertListener.mockImplementation(() => { throw new Error(privateDiagnostic); });

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at spawned listener\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed shutdown without exposing its diagnostic", async () => {
    const { input, report } = production();
    input.waitForSignedOut.mockRejectedValue(new Error(privateDiagnostic));
    input.stop.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at signed-out startup\. Dashboard shutdown could not be confirmed\.$/u);
    expect(report).not.toHaveBeenCalled();
  });
});

describe("release checkout browser probe", () => {
  it("stages Fast Duo files, then renders the sign-in route in full Chromium", async () => {
    const { instance, goto, getByRole, heading } = browser();

    await probeCheckoutBrowser(tooling, origin);

    expect(chromium.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: "chromium", headless: true }));
    expect(goto).toHaveBeenCalledExactlyOnceWith(signIn, expect.anything());
    expect(getByRole).toHaveBeenCalledExactlyOnceWith("heading", { name: "Log in to Relay", exact: true });
    expect(heading).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "visible" }));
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
    { problem: "returns an error", ok: false, url: signIn },
    { problem: "redirects elsewhere", ok: true, url: `${origin}/` },
  ])("closes Chromium if the sign-in route $problem", async ({ ok, url }) => {
    const { instance, goto, heading } = browser();
    goto.mockResolvedValue({ ok: () => ok, url: () => url });

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at sign-in route\.$/u);
    expect(heading).not.toHaveBeenCalled();
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it("fails if the page loads without the visible sign-in heading", async () => {
    const { instance, heading } = browser();
    heading.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at sign-in route\.$/u);
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it("fails if Chromium cannot shut down", async () => {
    const { instance } = browser();
    instance.close.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeCheckoutBrowser(tooling, origin)).rejects.toThrow(/^Production dashboard smoke failed at full Chromium shutdown\.$/u);
  });
});
