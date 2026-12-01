import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeProductionDashboard } from "../../../scripts/release/production-smoke.js";

const chromium = { launch: vi.fn() };
Reflect.set(globalThis, "__relayReleaseSmokeChromium", chromium);

const origin = "http://127.0.0.1:3938";
const signIn = `${origin}/?onboarding=login`;
const target = { tag: "v2026.11.30", commit: "a".repeat(40) };
const tooling = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const privateDiagnostic = "private\ndiagnostic";
const targets: string[] = [];

afterEach(() => {
  for (const target of targets.splice(0)) rmSync(target, { recursive: true, force: true });
});

function targetCheckout({ missing, stager = true }: { missing?: string; stager?: boolean } = {}): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-smoke-test-"));
  targets.push(root);
  cpSync(join(tooling, "fast-duo"), join(root, "fast-duo"), {
    recursive: true,
    filter: source => basename(source) !== "node_modules" && basename(source) !== missing,
  });
  if (stager) symlinkSync(join(tooling, "src"), join(root, "src"), "dir");
  const playwright = join(root, "node_modules", "playwright");
  mkdirSync(playwright, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "relay-release-target", private: true }));
  writeFileSync(join(playwright, "package.json"), JSON.stringify({ name: "playwright", main: "index.js" }));
  writeFileSync(join(playwright, "index.js"),
    "module.exports = { chromium: { launch: (...args) => globalThis.__relayReleaseSmokeChromium.launch(...args) } };\n");
  return root;
}

function production(gitOverrides: ReadonlyMap<string, string> = new Map(), checkout = targetCheckout()) {
  const heading = vi.fn(async () => {});
  const getByRole = vi.fn(() => ({ waitFor: heading }));
  const goto = vi.fn(async (): Promise<{ ok: () => boolean; url: () => string }> => ({ ok: () => true, url: () => signIn }));
  const context = {
    route: vi.fn(async () => {}),
    newPage: vi.fn(async () => ({ goto, getByRole })),
  };
  const browser = {
    newContext: vi.fn(async () => context),
    close: vi.fn(async () => {}),
  };
  chromium.launch.mockReset().mockResolvedValue(browser);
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
  return { input, report, browser, goto, getByRole, heading };
}

describe("production dashboard smoke", () => {
  it("passes when the owned signed-out dashboard serves sign-in from the verified release", async () => {
    const { input, report, browser, goto, getByRole, heading } = production();

    await probeProductionDashboard(input, report);

    expect(chromium.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: "chromium", headless: true }));
    expect(goto).toHaveBeenCalledExactlyOnceWith(signIn, expect.anything());
    expect(getByRole).toHaveBeenCalledExactlyOnceWith("heading", { name: "Log in to Relay", exact: true });
    expect(heading).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "visible" }));
    expect(browser.close).toHaveBeenCalledBefore(report);
    expect(input.assertListener).toHaveBeenCalledExactlyOnceWith("4321");
    expect(input.assertListener).toHaveBeenCalledBefore(report);
    expect(report).toHaveBeenCalledExactlyOnceWith("Production dashboard smoke passed (no updater in this build).");
    expect(input.stop).not.toHaveBeenCalled();
  });

  it("waits for shutdown after signed-out startup fails and suppresses the raw diagnostic", async () => {
    const { input, report } = production();
    const shutdown = Promise.withResolvers<void>();
    input.waitForSignedOut.mockRejectedValue(new Error(privateDiagnostic));
    input.stop.mockReturnValue(shutdown.promise);

    const failure = expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at signed-out startup\.$/u);
    await vi.waitFor(() => expect(input.stop).toHaveBeenCalledOnce());
    expect(report).not.toHaveBeenCalled();
    expect(chromium.launch).not.toHaveBeenCalled();
    shutdown.resolve();
    await failure;
  });

  it.each([
    ["attached HEAD", "rev-parse --abbrev-ref HEAD", "main"],
    ["HEAD at a different commit", "rev-parse HEAD", "b".repeat(40)],
    ["a tag at a different commit", `rev-parse refs/tags/${target.tag}^{commit}`, "b".repeat(40)],
  ])("stops the dashboard for %s", async (_problem, command, answer) => {
    const { input, report } = production(new Map([[command, answer]]));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow("failed at release checkout");
    expect(input.stop).toHaveBeenCalledOnce();
    expect(chromium.launch).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it.each(["workflow-manifest.json", "relay-manifest.json"])("stops the dashboard when %s is missing", async (manifest) => {
    const { input, report } = production(new Map(), targetCheckout({ missing: manifest }));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow("failed at Fast Duo files");
    expect(input.stop).toHaveBeenCalledOnce();
    expect(chromium.launch).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("stages Fast Duo files with the release checkout's stager, not the release tooling's", async () => {
    const { input, report } = production(new Map(), targetCheckout({ stager: false }));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at Fast Duo files\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(chromium.launch).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("launches Chromium with the release checkout's Playwright, not the release tooling's", async () => {
    const checkout = targetCheckout();
    rmSync(join(checkout, "node_modules"), { recursive: true });
    const { input, report } = production(new Map(), checkout);

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at full Chromium launch\.$/u);
    expect(chromium.launch).not.toHaveBeenCalled();
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("stops the dashboard if full Chromium cannot launch", async () => {
    const { input, report } = production();
    chromium.launch.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at full Chromium launch\.$/u);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it.each([
    { problem: "returns an error", ok: false, url: signIn },
    { problem: "redirects elsewhere", ok: true, url: `${origin}/` },
  ])("stops the dashboard and closes Chromium if the sign-in route $problem", async ({ ok, url }) => {
    const { input, report, browser, goto, heading } = production();
    goto.mockResolvedValue({ ok: () => ok, url: () => url });

    await expect(probeProductionDashboard(input, report)).rejects.toThrow("failed at sign-in route");
    expect(heading).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalledBefore(input.stop);
    expect(report).not.toHaveBeenCalled();
  });

  it("stops the dashboard if the page loads without the visible sign-in heading", async () => {
    const { input, report, browser, heading } = production();
    heading.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at sign-in route\.$/u);
    expect(browser.close).toHaveBeenCalledBefore(input.stop);
    expect(report).not.toHaveBeenCalled();
  });

  it("stops the dashboard if Chromium cannot shut down", async () => {
    const { input, report, browser } = production();
    browser.close.mockRejectedValue(new Error(privateDiagnostic));

    await expect(probeProductionDashboard(input, report)).rejects.toThrow(/^Production dashboard smoke failed at full Chromium shutdown\.$/u);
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
