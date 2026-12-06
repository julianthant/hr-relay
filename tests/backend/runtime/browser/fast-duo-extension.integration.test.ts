import { provisionWorkflowDuo, workflowExtensionTabId } from "../../../../src/backend/runtime/browser/workflow-duo-provider.js";
import { createDuoAssertion } from "../../../../src/backend/storage/configuration/duo-signing.js";
import { fixtureDuoSigningSource } from "../../../support/helpers/browser/duo-signing.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash, verify } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { z } from "zod";
import { stageFastDuoExtension } from "../../../../src/backend/runtime/browser/fast-duo-extension.js";
import { DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess } from "../../../../src/backend/runtime/browser/native-browser.js";

it("loads the staged workflow extension in full Chromium and answers a synthetic Duo page", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-fast-duo-browser-")));
  const extension = join(root, "extension");
  stageFastDuoExtension(realpathSync("fast-duo"), extension, "workflow");
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: join(root, "profile"), headless: true,
    extensionDirectory: extension, downloadsPath: root, acceptDownloads: false, viewport: { width: 800, height: 600 } });
  let owner: Awaited<ReturnType<typeof provisionWorkflowDuo>> | undefined;
  try {
    const matches = (url: string) => url.endsWith("/src/workflow-background.js");
    const worker = context.serviceWorkers().find(worker => matches(worker.url()))
      ?? await context.waitForEvent("serviceworker", { predicate: worker => matches(worker.url()) });
    const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const credential = { rpId: "duosecurity.com" as const, credentialId: Buffer.from("synthetic-id").toString("base64url"),
      privateKeyPkcs8: keys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), transport: "usb" as const };
    let count = 100;
    const source = fixtureDuoSigningSource({ credentials: () => [{ credentialId: credential.credentialId, rpId: credential.rpId,
      transport: credential.transport, isResidentCredential: false }], async sign(request) { return createDuoAssertion(credential, request, ++count); } });
    owner = await provisionWorkflowDuo({ context, config: resolveConfigWithProvenance({}, hostConfigFacts({}), systemClock).config,
      source, accountName: "alex@ucsd.edu", assertOwner() {}, assertSigningScope() {} });
    assert.equal(await worker.evaluate(() => {
      const api: unknown = Reflect.get(globalThis, "chrome");
      return typeof api === "object" && api !== null && Reflect.get(api, "storage") === undefined;
    }), true);
    await context.route("https://test.duosecurity.com/**", route => route.fulfill({ contentType: "text/html",
      body: '<!doctype html><input autocomplete="username" value="alex"><button onclick="document.body.dataset.trusted = 1">Yes, this is my device</button>' }));
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto("https://test.duosecurity.com/login");
    await page.waitForFunction(() => document.body.dataset.trusted === "1");
    const assertion = await page.evaluate(async id => {
      const credential = await navigator.credentials.get({ publicKey: { rpId: "duosecurity.com", challenge: new TextEncoder().encode("synthetic-challenge"),
        allowCredentials: [{ type: "public-key", id: Uint8Array.from(atob(id), c => c.charCodeAt(0)) }] } });
      if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAssertionResponse)) throw new Error("missing assertion");
      return { id: credential.id, auth: btoa(String.fromCharCode(...new Uint8Array(credential.response.authenticatorData))),
        client: btoa(String.fromCharCode(...new Uint8Array(credential.response.clientDataJSON))),
        signature: btoa(String.fromCharCode(...new Uint8Array(credential.response.signature))) };
    }, credential.credentialId);
    assert.equal(assertion.id, Buffer.from("synthetic-id").toString("base64url"));
    const auth = Buffer.from(assertion.auth, "base64"), client = Buffer.from(assertion.client, "base64");
    assert.deepEqual(auth.subarray(0, 32), createHash("sha256").update("duosecurity.com").digest());
    assert.equal(z.object({ origin: z.string() }).parse(JSON.parse(client.toString("utf8"))).origin, "https://test.duosecurity.com");
    assert.ok(verify("sha256", Buffer.concat([auth, createHash("sha256").update(client).digest()]), keys.publicKey, Buffer.from(assertion.signature, "base64")));
    const signed = count;
    const refused = await page.evaluate(async () => {
      try {
        await navigator.credentials.get({ publicKey: { rpId: "duosecurity.com", challenge: new TextEncoder().encode("synthetic-challenge"),
          allowCredentials: [{ type: "public-key", id: new TextEncoder().encode("unknown-platform-id") }] } });
        return "signed";
      } catch (error) { return error instanceof DOMException ? error.name : "unknown"; }
    });
    assert.equal(refused, "NotAllowedError");
    assert.equal(count, signed);
  } finally { try { await owner?.stop(); } finally { await context.close(); } }
});

it("binds a shared-browser ceremony to the leased tab the host identified and refuses the same request from another tab", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-fast-duo-tabs-")));
  const extension = join(root, "extension");
  stageFastDuoExtension(realpathSync("fast-duo"), extension, "workflow");
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: join(root, "profile"), headless: true,
    extensionDirectory: extension, downloadsPath: root, acceptDownloads: false, viewport: { width: 800, height: 600 } });
  const config = resolveConfigWithProvenance({}, hostConfigFacts({}), systemClock).config;
  let owner: Awaited<ReturnType<typeof provisionWorkflowDuo>> | undefined;
  try {
    const [leased, other] = await Promise.all([context.newPage(), context.newPage()]);
    const [leasedId, otherId] = [await workflowExtensionTabId(context, leased, config), await workflowExtensionTabId(context, other, config)];
    assert.notEqual(leasedId, otherId);
    assert.equal(await leased.title(), "");
    const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const credential = { rpId: "duosecurity.com" as const, credentialId: Buffer.from("synthetic-id").toString("base64url"),
      privateKeyPkcs8: keys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), transport: "usb" as const };
    let count = 100;
    const source = fixtureDuoSigningSource({ credentials: () => [{ credentialId: credential.credentialId, rpId: credential.rpId,
      transport: credential.transport, isResidentCredential: false }], async sign(request) { return createDuoAssertion(credential, request, ++count); } });
    // An owner that leaves right after installation is revoked: the next ceremony can install on the same tab.
    let ownerChecks = 0;
    await assert.rejects(provisionWorkflowDuo({ context, config, source, accountName: "alex@ucsd.edu", assertSigningScope() {}, tabId: leasedId,
      assertOwner() { if (++ownerChecks === 3) throw new Error("lease lost after install"); } }), /lease lost after install/u);
    const admitted = Promise.withResolvers<void>();
    owner = await provisionWorkflowDuo({ context, config, source, accountName: "alex@ucsd.edu", assertOwner() {}, assertSigningScope() {}, tabId: leasedId,
      admitted: admitted.promise });
    await context.route("https://test.duosecurity.com/**", route => route.fulfill({ contentType: "text/html",
      body: '<!doctype html><input autocomplete="username" value="alex"><button>Yes, this is my device</button>' }));
    const sign = (page: typeof leased) => page.evaluate(async id => {
      const timeout = new Promise<never>((_resolve, reject) => { setTimeout(() => { reject(new Error("timeout")); }, 3000); });
      try {
        await Promise.race([timeout, navigator.credentials.get({ publicKey: { rpId: "duosecurity.com", challenge: new TextEncoder().encode("synthetic-challenge"),
          allowCredentials: [{ type: "public-key", id: Uint8Array.from(atob(id), c => c.charCodeAt(0)) }] } })]);
        return "signed";
      } catch { return "refused"; }
    }, credential.credentialId);
    await Promise.all([leased.goto("https://test.duosecurity.com/login"), other.goto("https://test.duosecurity.com/login")]);
    assert.equal(await sign(other), "refused");
    assert.equal(count, 100, "another tab never reaches the signer");
    const queued = sign(leased);
    await leased.waitForTimeout(500);
    assert.equal(count, 100, "the leased tab's request stays queued until its Duo landing is admitted");
    admitted.resolve();
    assert.equal(await queued, "signed");
    assert.equal(count, 101);
  } finally { try { await owner?.stop(); } finally { await context.close(); } }
});

it("identifies each fresh shared tab before its first navigation", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-fast-duo-fresh-")));
  const extension = join(root, "extension");
  stageFastDuoExtension(realpathSync("fast-duo"), extension, "workflow");
  let owned: OwnedBrowserProcess | undefined;
  // The pipe-owned launch the shared host uses; Playwright's own launch did not show the stall.
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: join(root, "profile"), headless: true,
    extensionDirectory: extension, downloadsPath: root, acceptDownloads: false, viewport: null, timeoutMs: 30_000,
    ownedProcess: process => { owned = process; } });
  const config = resolveConfigWithProvenance({}, hostConfigFacts({}), systemClock).config;
  try {
    const ids = new Set<number>();
    // A fresh tab's initial blank document left about half of these probes waiting forever.
    for (let index = 0; index < 8; index += 1) {
      const page = await context.newPage();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { reject(new Error(`tab ${String(index)} probe stalled`)); }, 10_000); });
      try { ids.add(await Promise.race([workflowExtensionTabId(context, page, config), stalled])); }
      finally { clearTimeout(timer); }
      assert.equal(await page.title(), "");
    }
    assert.equal(ids.size, 8);
  } finally { await owned?.stop(10_000, true); }
}, 120_000);

it("revokes a ceremony whose Chromium dies mid-signature and drains the backend signer", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-fast-duo-lost-")));
  const extension = join(root, "extension");
  stageFastDuoExtension(realpathSync("fast-duo"), extension, "workflow");
  let owned: OwnedBrowserProcess | undefined;
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: join(root, "profile"), headless: true,
    extensionDirectory: extension, downloadsPath: root, acceptDownloads: false, viewport: null, timeoutMs: 30_000,
    ownedProcess: process => { owned = process; } });
  const config = resolveConfigWithProvenance({}, hostConfigFacts({}), systemClock).config;
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const credential = { rpId: "duosecurity.com" as const, credentialId: Buffer.from("synthetic-id").toString("base64url"),
    privateKeyPkcs8: keys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), transport: "usb" as const };
  let signing: () => void = () => undefined, release: () => void = () => undefined;
  const started = new Promise<void>(resolve => { signing = resolve; });
  const source = fixtureDuoSigningSource({ credentials: () => [{ credentialId: credential.credentialId, rpId: credential.rpId,
    transport: credential.transport, isResidentCredential: false }], async sign(request) {
    signing();
    await new Promise<void>(resolve => { release = resolve; });
    return createDuoAssertion(credential, request, 200);
  } });
  try {
    const page = await context.newPage();
    const owner = await provisionWorkflowDuo({ context, config, source, accountName: "alex@ucsd.edu", assertOwner() {}, assertSigningScope() {},
      tabId: await workflowExtensionTabId(context, page, config) });
    await context.route("https://test.duosecurity.com/**", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><p>Duo</p>" }));
    await page.goto("https://test.duosecurity.com/login");
    void page.evaluate(id => navigator.credentials.get({ publicKey: { rpId: "duosecurity.com", challenge: new TextEncoder().encode("synthetic-challenge"),
      allowCredentials: [{ type: "public-key", id: Uint8Array.from(atob(id), c => c.charCodeAt(0)) }] } }), credential.credentialId).catch(() => undefined);
    await started;
    await owned?.stop(10_000, true);
    release();
    await owner.stop();
  } finally { await owned?.stop(10_000, true); }
}, 120_000);
