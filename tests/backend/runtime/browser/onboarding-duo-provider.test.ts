import { onboardingProfileDirectory } from "../../../../src/backend/storage/browser-roots.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, existsSync, writeFileSync, unlinkSync, symlinkSync, linkSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { ProfileOnboardingDuoProviderError } from "../../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import { BIND, world } from "../../../support/helpers/browser/onboarding-duo-provider-fixture.js";

describe("draft Duo provider", () => {
  it("classifies a failed Relay target observation before browser launch or profile creation", async () => {
    const w = world(), failure = new Error("synthetic app observation refused"); w.refuseCapture(failure);
    try {
      await assert.rejects(w.provider.showBrowser(w.owner), error => error instanceof ProfileOnboardingDuoProviderError
        && error.kind === "unavailable" && error.reason === "provider" && error.cause === failure);
      assert.equal(w.launches(), 0); assert.equal(existsSync(onboardingProfileDirectory(w.browserRoot, 1)), false);
    } finally { await w.cleanup(); }
  });

  for(const pathKind of ["random","old-generation","changed-owner"] as const)it(`refuses an unbound ${pathKind} directory without effects`,async()=>{
    const w=world();
    const directory=pathKind==="random"?join(w.browserRoot,"onboarding-Abc123")
      :w.seedRoot({...w.owner,...(pathKind==="old-generation"?{generation:w.owner.generation+1}:{accountId:randomUUID()})});
    mkdirSync(directory,{mode:0o700});const retained=join(directory,"retained.txt");writeFileSync(retained,"retained browser data",{mode:0o644});
    try{
      await assert.rejects(w.rawProvider.showBrowser(w.owner),error=>error instanceof ProfileOnboardingDuoProviderError&&error.kind==="unknown");
      assert.equal(readFileSync(retained,"utf8"),"retained browser data");assert.equal(w.launches(),0);assert.equal(w.nativeProbes(),0);assert.deepEqual(w.calls,[]);
    }finally{await w.cleanup();}
  });
  for(const failure of ["busy","unproved","owner-drift","owner-fields"] as const)it(`keeps the exact existing profile before ${failure} reuse refusal`,async()=>{
    const w=world(),directory=w.seedRoot();
    mkdirSync(directory,{mode:0o700});const retained=join(directory,"retained.txt");writeFileSync(retained,"retained browser data",{mode:0o644});
    if(failure==="busy")w.refuseNative();
    if(failure==="unproved")w.withholdCloseEvent();
    if(failure==="owner-drift")w.revokeDuringProbe();
    if(failure==="owner-fields")w.mutateOwnerDuringProbe();
    try{
      await assert.rejects(w.rawProvider.showBrowser(w.owner));
      assert.equal(w.nativeProbes(),1);assert.equal(w.launches(),0);assert.equal(readFileSync(retained,"utf8"),"retained browser data");assert.deepEqual(w.calls,[]);
    }finally{await w.closeBrowser();await w.cleanup();}
  });
  it("replaces a registered root only after native closure and keeps retired handles absent",async()=>{
    const w=world(),directory=w.seedRoot();
    mkdirSync(directory,{mode:0o700});writeFileSync(join(directory,"retained.txt"),"old browser data",{mode:0o644});
    try{
      await w.rawProvider.showBrowser(w.owner);
      assert.notEqual(w.profile(),directory);assert.equal(existsSync(directory),false);assert.equal(w.nativeProbes(),1);assert.equal(w.launches(),1);assert.equal(existsSync(join(directory,"retained.txt")),false);
      assert.deepEqual(await w.rawProvider.closeBrowser(w.owner),{state:"closed"});assert.equal(existsSync(directory),false);assert.equal(w.nativeProbes(),2);
      await w.rawProvider.showBrowser(w.owner);assert.equal(w.nativeProbes(),2);assert.equal(w.launches(),2);
      assert.deepEqual(await w.rawProvider.closeBrowser(w.owner),{state:"closed"});assert.equal(existsSync(directory),false);assert.equal(w.nativeProbes(),3);
      assert.deepEqual(w.workerCalls,["browserInstall","browserNext","browserSelect","browserFocus","browserStop","browserInstall","browserNext","browserSelect","browserFocus","browserStop"]);
      assert.deepEqual(w.calls,[]);
    }finally{await w.closeBrowser();await w.cleanup();}
  });

  it("binds real observed username independently of issuer account ID and keeps repeated start idempotent", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      assert.equal(w.launches(), 1);
      assert.deepEqual(await w.send("bind", BIND), { ok: true, value: { accountId: w.attempt.accountId } });
      assert.equal(w.observed()?.tabId, 7);
      assert.equal(w.observed()?.contextId, BIND.documentId);
      const requestId = randomUUID();
      assert.deepEqual(await w.send("persist", { credentialId: "cHVibGljLWlk", privateKeyPkcs8: "synthetic", publicKeySpki: "synthetic",
        transport: "usb", isResidentCredential: false, createdAt: w.clock.now().toISOString() }), { ok: true, value: { revision: 1 } });
      await w.send("software-created", { credentialId: "cHVibGljLWlk", requestId });
      await w.send("sign", { credentialId: "cHVibGljLWlk", requestId: randomUUID(), origin: BIND.origin, rpId: "duosecurity.com", challenge: "AQID" });
      const osFocusBeforeCompletion = w.osFocuses();
      await w.send("portal-accepted", { credentialId: "cHVibGljLWlk", requestId });
      assert.deepEqual(w.calls, ["persist", "ceremony", "sign", "sign-return", "portal-accepted"]);
      assert.equal(w.selectedPages.at(-1), "chrome-extension://owned-extension/src/options.html");
      assert.equal(w.osFocuses(), osFocusBeforeCompletion, "background completion selects its tab without activating the app");
      assert.deepEqual(await w.provider.cancel(w.attempt), { state: "closed" });
      assert.equal(existsSync(w.profile()), true);
      assert.deepEqual(await w.provider.closeBrowser(w.owner), { state: "closed" });
      assert.equal(existsSync(w.profile()), false);
    } finally { await w.cleanup(); }
  });

  it("refuses foreign attempt cancellation without closing the owned browser", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      await assert.rejects(w.provider.cancel({ ...w.attempt, attemptId: randomUUID() }), error => error instanceof ProfileOnboardingDuoProviderError && error.kind === "refused");
      assert.equal(existsSync(w.profile()), true);
    } finally { await w.cleanup(); }
  });

  for (const reason of ["expiry", "revocation"] as const) it(`rejects ${reason} before pending custody and never grants a stale ACK`, async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      await w.send("bind", BIND);
      if (reason === "expiry") w.clock.advanceWall(600001); else w.revoke();
      assert.deepEqual(await w.send("persist", { credentialId: "cHVibGljLWlk", privateKeyPkcs8: "synthetic", publicKeySpki: "synthetic",
        transport: "usb", isResidentCredential: false, createdAt: w.clock.now().toISOString() }), { ok: false });
      assert.ok(!w.calls.includes("persist"));
    } finally { await w.cleanup(); }
  });

  it("refuses a binder returning a different operation before accepting any enrollment", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, async input => ({ ...await w.bind(input), attempt: { ...w.attempt, operationId: randomUUID() } }), w.reportFailure);
      assert.deepEqual(await w.send("bind", BIND), { ok: false });
      assert.ok(!w.calls.includes("persist"));
      assert.ok(!w.calls.includes("unknown"));
    } finally { await w.cleanup(); }
  });

  it("refuses expired start before browser launch", async () => {
    const w = world();
    try {
      w.clock.advanceWall(600001);
      await assert.rejects(w.provider.start(w.attempt, w.bind, w.reportFailure), error => error instanceof ProfileOnboardingDuoProviderError && error.kind === "refused");
      assert.equal(w.launches(), 0);
    } finally { await w.cleanup(); }
  });
  it("binds the verified top-level Duo page when it also contains same-origin child frames", async () => {
    const w = world("darwin", { duoPage: true });
    w.sameOriginChildFrame();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      assert.deepEqual(await w.send("bind", BIND), { ok: true, value: { accountId: w.attempt.accountId } });
    } finally { await w.cleanup(); }
  });

  for (const kind of ["symlink", "hardlink"] as const) it(`refuses ${kind} public source before launch`, async () => {
    const w = world();
    try {
      const source = join(w.extensionDirectory, "src", "relay-background.js");
      const target = join(w.extensionDirectory, "unlisted.txt");
      unlinkSync(source);
      if (kind === "symlink") symlinkSync(target, source); else linkSync(target, source);
      await assert.rejects(w.provider.start(w.attempt, w.bind, w.reportFailure), error => error instanceof ProfileOnboardingDuoProviderError && error.kind === "unavailable");
      assert.equal(w.launches(), 0);
    } finally { await w.cleanup(); }
  });

  it("reports real browser closure before binding through the issued attempt callback", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      await w.closeBrowser();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(w.failures.length, 1);
      const failure = w.failures[0];
      assert.ok(failure instanceof ProfileOnboardingDuoProviderError);
      assert.equal(failure.kind, "unavailable");
    } finally { await w.cleanup(); }
  });

  it("ordinary software-key window close does not invent a portal failure or erase pending custody", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      await w.send("bind", BIND);
      await w.send("persist", { credentialId: "cHVibGljLWlk", privateKeyPkcs8: "synthetic", publicKeySpki: "synthetic",
        transport: "usb", isResidentCredential: false, createdAt: w.clock.now().toISOString() });
      await w.send("software-created", { credentialId: "cHVibGljLWlk", requestId: randomUUID() });
      await w.closeBrowser();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(w.failures, []);
      assert.ok(w.calls.includes("unknown"));
      assert.ok(!w.calls.includes("portal-accepted"));
      assert.ok(existsSync(w.profile()), "context closure retains the profile until owner cleanup");
      assert.deepEqual(await w.provider.closeBrowser(w.owner), { state: "closed" });
      assert.equal(existsSync(w.profile()), false);
      const retained = [...w.calls];
      await w.provider.showBrowser(w.owner);
      assert.equal(w.launches(), 2); assert.equal(w.portalPages(), 0);
      assert.deepEqual(w.calls, retained);
    } finally { await w.cleanup(); }
  });

});

describe("draft document observations around native authority awaits", () => {
  for (const boundary of ["persist", "sign", "sign-return", "ceremony", "portal-accepted"] as const) it(`withholds ACK when document changes during ${boundary}`, async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      await w.send("bind", BIND);
      const requestId = randomUUID();
      const pending = { credentialId: "cHVibGljLWlk", privateKeyPkcs8: "synthetic", publicKeySpki: "synthetic",
        transport: "usb", isResidentCredential: false, createdAt: w.clock.now().toISOString() };
      if (boundary !== "persist") await w.send("persist", pending);
      if (["sign", "sign-return", "portal-accepted"].includes(boundary)) await w.send("software-created", { credentialId: "cHVibGljLWlk", requestId });
      w.driftOn(boundary);
      const result = boundary === "persist" ? await w.send("persist", pending)
        : boundary === "ceremony" ? await w.send("software-created", { credentialId: "cHVibGljLWlk", requestId })
        : boundary === "portal-accepted" ? await w.send("portal-accepted", { credentialId: "cHVibGljLWlk", requestId })
        : await w.send("sign", { credentialId: "cHVibGljLWlk", requestId: randomUUID(), origin: BIND.origin, rpId: "duosecurity.com", challenge: "AQID" });
      assert.deepEqual(result, { ok: false });
      await w.provider.cancel(w.attempt);
      assert.equal(w.calls.includes("unknown"), boundary !== "portal-accepted");
      assert.equal(w.failures.length, boundary === "portal-accepted" ? 0 : 1);
      if (boundary === "sign" || boundary === "sign-return") assert.ok(w.calls.includes("sign"));
    } finally { await w.cleanup(); }
  });

  it("ends a keyless attempt as retryable when the document changes during binding", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, async input => { const capability = await w.bind(input); w.drift(); return capability; }, w.reportFailure);
      assert.deepEqual(await w.send("bind", BIND), { ok: false });
      await w.provider.cancel(w.attempt);
      assert.ok(!w.calls.includes("unknown"));
      assert.equal(w.failures.length, 1);
      const failure = w.failures[0]; assert.ok(failure instanceof ProfileOnboardingDuoProviderError); assert.equal(failure.kind, "refused");
    } finally { await w.cleanup(); }
  });

  it("withholds the owner binder when the owned provider tab observation fails", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      assert.equal(w.launches(), 1);
      assert.equal(w.observed(), undefined);
      assert.equal(w.workerCalls.includes("assertContext"), false);
      w.drift();
      assert.deepEqual(await w.send("bind", BIND), { ok: false });
      assert.equal(w.observed(), undefined);
      assert.deepEqual(w.calls, []);
      assert.equal(w.workerCalls.includes("assertContext"), true);
      assert.equal(w.failures.length, 1);
      const failure = w.failures[0];
      if (!(failure instanceof ProfileOnboardingDuoProviderError)) assert.fail("owned tab observation did not fail");
      assert.equal(failure.kind, "refused");
      if (!(failure.cause instanceof Error)) assert.fail("owned tab observation did not fail");
      assert.equal(failure.cause.message, "synthetic document drift");
    } finally { await w.cleanup(); }
  });
});

it.each(["prelaunch", "clean-setup", "unproved-setup"] as const)("proves old recovery before independent replacement failure: %s", async (phase) => {
  const w = world(), original = new Error("persistent replacement fixture failure");
  try {
    const recover = w.rawProvider.recoverBrowser?.bind(w.rawProvider), readState = w.rawProvider.browserState?.bind(w.rawProvider);
    assert.ok(recover); assert.ok(readState);
    await w.rawProvider.showBrowser(w.owner);
    const oldDirectory = w.profile();
    await assert.rejects(recover(w.owner, 0));
    await assert.rejects(recover({ ...w.owner, operationId: randomUUID() }, 1));
    assert.equal(w.nativeProbes(), 0);
    assert.equal(w.launches(), 1);
    assert.equal(existsSync(oldDirectory), true);
    await recover(w.owner, 1);
    assert.equal(w.nativeProbes(), 1); assert.equal(existsSync(oldDirectory), false); assert.equal(w.launches(), 1);
    assert.deepEqual(readState(w.owner.operationId), { state: "closed", generation: 1 });
    if (phase === "prelaunch") w.refuseCapture(original);
    else { w.refuseBrowserSetup(original, 0); if (phase === "unproved-setup") w.refuseNative(); }
    await assert.rejects(w.rawProvider.showBrowser(w.owner), error => {
      if (phase === "prelaunch") assert.ok(error instanceof ProfileOnboardingDuoProviderError && error.cause === original);
      else if (phase === "clean-setup") assert.equal(error, original);
      else assert.ok(error instanceof AggregateError && error.errors.includes(original));
      return true;
    });
    assert.equal(w.launches(), phase === "prelaunch" ? 1 : 2);
    const state = readState(w.owner.operationId); assert.equal(state.state, "failed");
    if (state.state === "failed") assert.equal(state.code, phase === "unproved-setup" ? "DUO_SETUP_FILES_BUSY" : "DUO_SETUP_OPEN_FAILED");
    const closure = await w.rawProvider.closeBrowser(w.owner);
    assert.equal(closure.state, phase === "unproved-setup" ? "uncertain" : "closed");
    if (phase !== "unproved-setup") assert.equal(existsSync(w.profile()), false);
  } finally { await w.closeBrowser(); await w.cleanup(); }
});
