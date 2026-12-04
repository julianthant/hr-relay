import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type ConnectOverCDPTransport } from "playwright";
import { afterEach, it, vi } from "vitest";
import { DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess } from "../../../../src/backend/runtime/browser/native-browser.js";
import { createSharedCdpPipe, workerCdpCommand } from "../../../../src/backend/runtime/browser/shared-cdp-pipe.js";
import { BrowserHostRequest, BrowserHostResponse } from "../../../../src/backend/runtime/browser/workflow-browser-messages.js";
import { installNativeSsoGuard } from "../../../../src/backend/systems/browser-shared/ucsd-sso-guard.js";
import { submitPinnedUcsdSsoCredentials } from "../../../../src/backend/systems/browser-shared/ucsd-sso.js";
import { scaledMs } from "../../../support/time-scale.js";

const SSO = "https://a5.ucsd.edu/tritON/profile/SAML2/Redirect/SSO";
const PASSWORD = `synthetic-password-${randomUUID()}`;
const FORM = `<form action="${SSO}" method="post"><input id="ssousername" name="username"><input id="ssopassword" type="password" name="password"><button name="_eventId_proceed">Sign in</button></form>`;

afterEach(() => { vi.restoreAllMocks(); });

function captureOutput(): string[] {
  const lines: string[] = [];
  const record = (...values: unknown[]) => { lines.push(values.map(value => value instanceof Error ? `${value.message} ${String(value.stack)}` : String(value)).join(" ")); };
  for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) vi.spyOn(console, method).mockImplementation(record);
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
      record(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });
  }
  return lines;
}

it("submits the guarded login through worker IPC without the password reaching logs, errors or refusals", async () => {
  const profileDirectory = mkdtempSync(join(tmpdir(), "relay-shared-sso-"));
  const output = captureOutput(), refusals: string[] = [];
  let ipcCarriedPassword = false, posted: string | null = null;
  let owned: OwnedBrowserProcess | undefined, shared: ReturnType<typeof createSharedCdpPipe> | undefined;
  try {
    const host = await DEFAULT_BROWSER_LAUNCHER.launch({
      profileDirectory, headless: true, nativeOnly: true, extensionDirectory: "", acceptDownloads: false,
      downloadsPath: profileDirectory, viewport: null, timeoutMs: scaledMs(10_000),
      ownedProcess: value => { owned = value; }, sharedPipe: value => { shared = value; },
    });
    const pipe = shared;
    assert.ok(pipe);
    const [tab, other] = await Promise.all([host.newPage(), host.newPage()]);
    await other.setContent("<title>Other system</title>");
    const probe = await host.newCDPSession(tab);
    const { targetInfo } = await probe.send("Target.getTargetInfo").finally(() => probe.detach());
    const attachment = randomUUID();
    // Each frame crosses the worker IPC schemas as a serialized message, as child.send does.
    const frame = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
    const connection = await pipe.attach({ targetId: targetInfo.targetId, cookieHost: () => URL.parse(tab.url())?.hostname ?? "",
      deliver: message => {
        const response = BrowserHostResponse.parse(frame({ kind: "workflow-browser-message", attachment, message }));
        if (response.kind !== "workflow-browser-message") return;
        const error = response.message["error"];
        if (typeof error === "object" && error !== null && "message" in error) refusals.push(String(error.message));
        transport.onmessage?.(response.message);
      },
      disconnected: () => transport.onclose?.() });
    const transport: ConnectOverCDPTransport = {
      send: message => {
        const serialized = JSON.stringify({ kind: "workflow-browser-send", attachment, command: workerCdpCommand(message) });
        ipcCarriedPassword ||= serialized.includes(PASSWORD);
        const request = BrowserHostRequest.parse(JSON.parse(serialized));
        if (request.kind === "workflow-browser-send") connection.send(request.command);
      },
      close: () => transport.onclose?.(),
    };
    const worker = await chromium.connectOverCDP(transport, { noDefaults: true, timeout: scaledMs(5_000) });
    const context = worker.contexts()[0], page = context?.pages()[0];
    assert.ok(context && page);
    assert.equal(context.pages().length, 1, "the worker sees only its leased tab");
    await installNativeSsoGuard(context);
    await context.route("**/*", async route => {
      if (route.request().method() === "POST") {
        posted = new URLSearchParams(route.request().postData() ?? "").get("password");
        await route.fulfill({ contentType: "text/html", body: "Awaiting native MFA" });
      } else await route.fulfill({ contentType: "text/html", body: FORM });
    });
    await page.goto(SSO);
    await submitPinnedUcsdSsoCredentials(page, async () => ({ userId: "synthetic-user", password: PASSWORD }), () => {}, scaledMs(5_000),
      "/tritON/profile/SAML2/Redirect/SSO");
    assert.equal(await page.locator("body").textContent(), "Awaiting native MFA");
    assert.equal(posted, PASSWORD, "the guarded POST carried the password");
    assert.ok(ipcCarriedPassword, "the password crossed the worker IPC path");
    assert.equal(await other.title(), "Other system", "the other system's tab is untouched");
    await connection.close();
    await worker.close();
  } finally {
    if (owned !== undefined) await owned.stop(scaledMs(5_000), true);
    rmSync(profileDirectory, { recursive: true, force: true });
  }
  for (const line of [...output, ...refusals]) assert.equal(line.includes(PASSWORD), false, `password leaked into: ${line.slice(0, 80)}`);
});
