import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type ConnectOverCDPTransport, type Page } from "playwright";
import { DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess } from "../../../src/backend/runtime/browser/native-browser.js";
import { createSharedCdpPipe, workerCdpCommand } from "../../../src/backend/runtime/browser/shared-cdp-pipe.js";
import { scaledMs } from "../../support/time-scale.js";
import { it } from "vitest";
import { runBrowserRootUnknownHandoffCase, runCredentialSourceRetentionCase } from "../../support/helpers/credential-source-retention.js";

it("reacquires and releases full Chromium twice under genuine held registry authority in an owned child", async () => {
  await runCredentialSourceRetentionCase("browser-root-native-success");
});

for (const scenario of ["browser-root-busy", "browser-root-close-unproved", "browser-root-stage-close",
  "browser-root-observed-publication", "browser-root-rm-refusal"] as const)
  it(`retains exact browser custody at the reached ${scenario} boundary until actual owned child close`, async () => {
    await runCredentialSourceRetentionCase(scenario);
  });


it("refuses an unknown predecessor under a genuinely new lease after actual owned source child close", async () => {
  await runBrowserRootUnknownHandoffCase();
});

it("exposes one leased page per CDP attachment and leaves the authenticated document alive after detaching", async () => {
  const profileDirectory = mkdtempSync(join(tmpdir(), "relay-shared-browser-"));
  let owned: OwnedBrowserProcess | undefined, shared: ReturnType<typeof createSharedCdpPipe> | undefined;
  try {
    const context = await DEFAULT_BROWSER_LAUNCHER.launch({
      profileDirectory, headless: true, nativeOnly: true, extensionDirectory: "", acceptDownloads: false,
      downloadsPath: profileDirectory, viewport: null, timeoutMs: scaledMs(10_000),
      ownedProcess: value => { owned = value; }, sharedPipe: value => { shared = value; },
    });
    const pipe = shared;
    assert.ok(pipe);
    const [crm, ucpath] = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all([
      crm.goto("data:text/html,<title>CRM</title>"),
      ucpath.goto("data:text/html,<title>UCPath</title>"),
    ]);
    const attach = async (tab: Page) => {
      const session = await context.newCDPSession(tab);
      const { targetInfo } = await session.send("Target.getTargetInfo").finally(() => session.detach());
      const disconnect = () => transport.onclose?.();
      const connection = await pipe.attach({ targetId: targetInfo.targetId, cookieHost: () => "",
        deliver: message => transport.onmessage?.(message), disconnected: disconnect });
      const transport: ConnectOverCDPTransport = {
        send: message => connection.send(workerCdpCommand(message)),
        close: disconnect,
      };
      const browser = await chromium.connectOverCDP(transport, { noDefaults: true, timeout: scaledMs(5_000) });
      const pages = browser.contexts()[0]?.pages();
      assert.equal(pages?.length, 1);
      const page = pages?.[0];
      assert.ok(page);
      return { page, release: async () => { await connection.close(); await browser.close(); } };
    };
    const [first, second] = await Promise.all([attach(ucpath), attach(crm)]);
    assert.equal(await first.page.title(), "UCPath");
    assert.equal(await second.page.title(), "CRM");
    await first.page.reload();
    await first.page.locator("body").evaluate(body => { body.dataset.authenticated = "true"; });
    await first.release();
    assert.equal(ucpath.isClosed(), false);
    const replacement = await attach(ucpath);
    assert.equal(await replacement.page.locator("body").getAttribute("data-authenticated"), "true");
    assert.equal(await second.page.title(), "CRM");
    await Promise.all([replacement.release(), second.release()]);
  } finally {
    if (owned !== undefined) await owned.stop(scaledMs(5_000), true);
    rmSync(profileDirectory, { recursive: true, force: true });
  }
});
