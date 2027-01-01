// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import * as commandContext from "../../../../../src/dashboard/state/client-context.js";
import * as commandModel from "../../../../../src/dashboard/state/client-context-model.js";
import type { EditableSettingsWire } from "../../../../../src/models/dashboard/settings-editor.js";
import type { CommandOutcome } from "../../../../../src/dashboard/app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../../../../src/dashboard/app/dashboard-app-model.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { useProtectedSettings } from "../../../../../src/dashboard/surfaces/settings/providers/settings-protected-model.js";
import { checkedSettingsResult, protectedReadbackConfirms } from "../../../../../src/dashboard/surfaces/settings/editor/settings-attempt-model.js";
import { MarkedProtectedSettingsCommandRequestSchema, ProtectedSettingsCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { attemptUnresolved } from "../../../../../src/dashboard/app/commands/command-outcome.js";
import { FixtureCommandBinding } from "../../../../support/helpers/dashboard/command-binding.js";
import { syntheticSettingsAuthority } from "../../../../support/helpers/dashboard/settings-harness.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function unlocked(h: Awaited<ReturnType<typeof mountRecovery>>) {
  await vi.waitFor(async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); }); assert.equal(h.controller().locked, false); }, { timeout: 5000, interval: 50 });
}

async function held(h: Awaited<ReturnType<typeof mountRecovery>>) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    assert.equal(h.controller().save.state, "unconfirmed");
    assert.equal(h.controller().locked, true);
    assert.equal(h.controller().verification?.retry, undefined);
    assert.equal(h.binding().executor.retainedAttempts().some(attemptUnresolved), true);
  }, { timeout: 5000, interval: 50 });
  const { executor, scope } = h.binding();
  const attempt = executor.retainedAttempts().find(attemptUnresolved);
  assert.ok(attempt);
  assert.equal(executor.resolve(attempt.request.commandId, true, scope), undefined);
}

async function mountRecovery(read?: (signal?: AbortSignal) => Promise<EditableSettingsWire> | undefined, discard?: Parameters<typeof useProtectedSettings>[1]) {
  const authority = await syntheticSettingsAuthority(); cleanups.push(authority.close);
  const sent: string[] = [];
  let loseReply = true;
  let available = true;
  let key = 0, requestKey = 0;
  let onMount: (() => void) | undefined;
  const accepted: number[] = [];
  let nowIso: string | undefined;
  let beforeEffect: ((body: string) => Promise<void> | void) | undefined;
  const problems: string[] = [];
  let documentWire = authority.read();
  let binding: DashboardCommandBinding | undefined;
  let controller: ReturnType<typeof useProtectedSettings> | undefined;
  const originalBindingHook = commandModel.useDashboardCommandBinding;
  vi.spyOn(commandModel, "useDashboardCommandBinding").mockImplementation(() => {
    const current = originalBindingHook();
    return available ? current : undefined;
  });
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (_url, init) => {
    assert.equal(typeof init?.body, "string");
    if (typeof init?.body !== "string") throw new Error("command body missing");
    sent.push(init.body);
    const request = ProtectedSettingsCommandRequestSchema.safeParse(JSON.parse(init.body));
    if (!request.success) throw new Error("marked transport fixture lost reply");
    await beforeEffect?.(init.body);
    const result = authority.execute(request.data);
    if (loseReply) throw new Error("reply lost after effect");
    return Response.json(result);
  } });
  function Harness() {
    const visit = key;
    binding = originalBindingHook();
    controller = useProtectedSettings({ actorId: "local-operator", readReady: true, editable: true, document: documentWire,
      refresh: async () => authority.read(), readCurrent: async (signal?: AbortSignal) => read?.(signal) ?? authority.read(),
      acceptReadback: value => {
        accepted.push(visit);
        documentWire = value;
      }, onSaveProblem: problem => { problems.push(problem.title); } }, discard);
    useLayoutEffect(() => { onMount?.(); }, []);
    return createElement("div", null, controller.save.state);
  }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  const render = async () => { await act(async () => root.render(createElement(commandContext.DashboardClientProvider, { client,
    children: createElement(FixtureCommandBinding, { nowIso, requestKey, actorId: "local-operator", children: createElement(Harness, { key }) }) }))); };
  await render();
  assert.ok(binding);
  const executor = binding.executor;
  const execute = executor.execute.bind(executor);
  const replay = executor.replay.bind(executor);
  const settlements: Promise<CommandOutcome>[] = [];
  vi.spyOn(executor, "execute").mockImplementation((input, options) => {
    const settlement = execute(input, options); settlements.push(settlement); return settlement;
  });
  vi.spyOn(executor, "replay").mockImplementation((commandId, options) => {
    const settlement = replay(commandId, options); settlements.push(settlement); return settlement;
  });
  const action = async (invoke: () => void): Promise<void> => {
    await act(async () => {
      const before = settlements.length;
      invoke();
      await Promise.all(settlements.slice(before));
    });
  };
  return { authority, sent, render, host, action, problems, accepted,
    changeDay: async () => {
      requestKey++;
      await render();
    },
    replaceAuthority: async () => {
      nowIso = "2026-01-02T12:00:00.000Z";
      await render();
    },
    remount: async (mount?: () => void) => {
      onMount = mount;
      key += 1;
      await render();
    },
    beforeEffect(next: typeof beforeEffect) { beforeEffect = next; },
    controller: () => { assert.ok(controller); return controller; },
    binding: () => { assert.ok(binding); return binding; },
    setAvailable(value: boolean) { available = value; },
    restoreReply() { loseReply = false; },
  };
}

it("blocks protected submit and autosave during discard checks, then resumes only the autosave draft", async () => {
  const discard = { pending: false, ref: { current: false } };
  const h = await mountRecovery(undefined, discard);
  h.restoreReply();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await h.action(() => {
      h.controller().update("ucpathPassword", "synthetic-explicit-password", true);
      h.controller().update("ucpathUserId", "synthetic-operator");
    });
    discard.ref.current = true;
    await h.action(() => h.controller().submit("ucpathPassword"));
    discard.pending = true;
    await h.render();
    await h.action(() => { vi.advanceTimersByTime(1200); });
    assert.equal(h.sent.length, 0);
    discard.ref.current = false;
    discard.pending = false;
    await h.render();
    await h.action(() => { vi.advanceTimersByTime(1200); });
    assert.equal(h.sent.length, 1);
    const [body] = h.sent;
    assert.ok(body);
    assert.deepEqual(ProtectedSettingsCommandRequestSchema.parse(JSON.parse(body)).payload.entries,
      { ucpathUserId: { set: "synthetic-operator" } });
    assert.equal(h.controller().dirtyCount, 1);
  } finally {
    vi.useRealTimers();
  }
});

it("retains marked-only pseudonym recovery without a render throw or a metadata replay", async () => {
  const entries = { activityPersonPseudonym: { set: "<set>" } };
  const h = await mountRecovery();
  const document = h.authority.read(); assert.equal(document.protectedSettings.state, "available");
  if (document.protectedSettings.state !== "available") assert.fail("protected authority unavailable");
  const request = MarkedProtectedSettingsCommandRequestSchema.parse({ family: "settings", type: "apply-protected-settings",
    commandId: "11111111-1111-4111-8111-111111111111", requestedAt: h.binding().authority.now(),
    requestedBy: "local-operator", source: "settings-surface", target: { expectedRevision: document.protectedSettings.readback.revision },
    payload: { protectedSchemaHash: document.protectedSettings.protectedSchemaHash, writeId: "22222222-2222-4222-8222-222222222222", entries } });
  const binding = h.binding();
  await act(async () => { await binding.executor.execute(request, { scope: binding.scope, readback: async (original, reply) => {
    const full = ProtectedSettingsCommandRequestSchema.parse(original);
    const result = checkedSettingsResult(full, reply); const readback = h.authority.read();
    return { state: protectedReadbackConfirms(full, result, readback) ? "matched" : "mismatch", evidence: readback };
  } }); });
  await h.render();
  assert.equal(h.controller().locked, true, "the adopted unknown attempt holds the control while it is read back");
  const before = h.sent.length;
  await held(h);
  assert.equal(h.sent.length, before, "a marked-only recovery is read back, never posted again");
  assert.equal(binding.executor.retainedAttempts().some(attemptUnresolved), true, "a marker cannot settle the attempt");
  await h.render();
  assert.equal(h.controller().locked, true, "the hold survives a later render");
  await act(async () => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/after-recovery"));
  await h.action(() => h.controller().submit());
  assert.equal(h.sent.length, before, "the unresolved write blocks a new submit");
});

it("writes a literal marker UCPath password once and reports the lost reply as unconfirmed", async () => {
  const h = await mountRecovery();
  const before = h.authority.credentials.read();
  await act(async () => h.controller().update("ucpathPassword", "<set>"));
  await h.action(() => h.controller().submit());
  await held(h);
  assert.equal(h.sent.length, 1, "the lost reply is read back without resending the password");
  assert.equal(h.authority.credentials.read().revision, before.revision + 1);
  assert.equal(h.authority.credentials.read().entries.ucpathPassword?.value, "<set>");
  assert.deepEqual(h.problems, [], "the marker cannot confirm the original value");
});

it("reads a stored write with a lost reply back once, across losing and regaining authority, and never resends it", async () => {
  const h = await mountRecovery();
  const before = h.authority.credentials.read().revision;
  await act(async () => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/retained-operator"));
  await h.action(() => h.controller().submit());
  h.setAvailable(false); await h.render();
  h.setAvailable(true); await h.render();
  await held(h);
  assert.equal(h.sent.length, 1, "the lost reply is read back, never resent");
  assert.equal(h.authority.credentials.read().revision, before + 1);
  assert.equal(h.controller().dirtyCount, 0);
  assert.equal(h.binding().executor.retainedAttempts().some(attemptUnresolved), true);
  h.restoreReply();
  await act(async () => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/next-operator"));
  await h.action(() => h.controller().submit());
  assert.equal(h.sent.length, 1);
  await held(h);
});

it("writes a dialog-held credential only on explicit submit, never on the autosave timer or after reset", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); cleanups.push(() => { vi.useRealTimers(); });
  const h = await mountRecovery();
  await act(async () => { h.controller().setExplicitSave(true); });
  await act(async () => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/held-operator"));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  assert.equal(h.sent.length, 0, "no dispatch past the autosave timer while the dialog holds the draft");
  await act(async () => h.controller().reset("sharepointOnboardingRosterUrl"));
  await act(async () => { h.controller().setExplicitSave(false); await vi.advanceTimersByTimeAsync(5000); });
  assert.equal(h.sent.length, 0, "no dispatch after Cancel");
  await act(async () => { h.controller().setExplicitSave(true); });
  await act(async () => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/confirmed-operator"));
  await h.action(() => h.controller().submit());
  assert.equal(h.sent.length, 1, "one dispatch for the confirmed Save");
});

it("holds an unresolved save when the save never arrived and another save set a different value", async () => {
  const h = await mountRecovery();
  const before = h.authority.credentials.read().revision;
  h.beforeEffect(body => {
    h.beforeEffect(undefined);
    const lost = ProtectedSettingsCommandRequestSchema.parse(JSON.parse(body));
    h.authority.execute(ProtectedSettingsCommandRequestSchema.parse({ ...lost, commandId: crypto.randomUUID(),
      payload: { ...lost.payload, writeId: crypto.randomUUID(), entries: { sharepointOnboardingRosterUrl: { set: "https://example.test/someone-else" } } } }));
    throw new Error("request dropped before Relay");
  });
  await act(async () => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/mine"));
  await h.action(() => h.controller().submit());
  await held(h);
  assert.equal(h.authority.credentials.read().revision, before + 1, "only the other save landed");
  assert.equal(h.authority.credentials.read().entries.sharepointOnboardingRosterUrl?.value, "https://example.test/someone-else");
  assert.deepEqual(h.problems, [], "a newer revision with another value is no proof of this save");
  assert.equal(h.sent.length, 1, "read back, never resent");
});

it("follows a save still in flight across a remount and unlocks the new editor when it confirms", async () => {
  const h = await mountRecovery();
  h.restoreReply();
  let release!: () => void;
  h.beforeEffect(() => new Promise<void>(resolve => { release = resolve; }));
  await act(async () => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/in-flight"));
  await act(async () => { h.controller().submit(); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(h.sent.length, 1);
  await h.remount();
  assert.equal(h.controller().locked, true, "the new editor holds the control while the save is outstanding");
  h.beforeEffect(undefined);
  await act(async () => { release(); });
  await unlocked(h);
  assert.deepEqual(h.problems, [], "a confirmed save ends silently");
  assert.equal(h.authority.credentials.read().entries.sharepointOnboardingRosterUrl?.value, "https://example.test/in-flight");
  await act(async () => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/after-remount"));
  await h.action(() => h.controller().submit());
  assert.equal(h.sent.length, 2, "the next save reaches Relay");
});

async function holdRecovery(receipt = false) {
  const read = Promise.withResolvers<EditableSettingsWire>();
  const current = vi.fn(() => read.promise);
  let first = receipt;
  const h = await mountRecovery(() => {
    if (!first) return current();
    first = false;
    return Promise.reject(new Error("initial read unavailable"));
  });
  if (receipt) h.restoreReply();
  const revision = h.authority.credentials.read().revision;
  await h.action(() => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/held"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(() => { vi.useRealTimers(); });
  await h.action(() => h.controller().submit());
  const flush = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(1); }); };
  await flush();
  assert.equal(current.mock.calls.length, 1);
  assert.equal(h.controller().locked, true);
  const { executor, scope } = h.binding();
  const attempt = executor.retainedAttempts().find(attemptUnresolved);
  assert.ok(attempt);
  const reply = attempt.outcome?.reply;
  if (receipt) assert.ok(reply && "state" in reply && reply.state === "applied" && reply.commandId === attempt.request.commandId);
  else assert.equal(reply, undefined);
  assert.equal(executor.resolve(attempt.request.commandId, true, scope), undefined);
  const assertReceipt = () => {
    const settled = executor.retainedAttempts().find(item => item.request === attempt.request);
    assert.equal(settled?.outcome?.kind, receipt ? "confirmed" : "uncertain");
    assert.equal(settled?.outcome?.reply, reply);
  };
  return { ...h, current, flush, assertReceipt, reject: read.reject, finish: async () => {
    await act(async () => { read.resolve(h.authority.read()); });
    assert.equal(h.sent.length, 1);
    assert.equal(h.authority.credentials.read().revision, revision + 1);
    assert.deepEqual(h.problems, []);
  } };
}

it("joins one protected recovery across Settings visits and releases the reopened editor", async () => {
  const h = await holdRecovery(true);
  const resolve = vi.spyOn(h.binding().executor, "resolve");
  await h.remount();
  await h.flush();
  assert.equal(h.controller().locked, true);
  assert.equal(h.current.mock.calls.length, 1);
  await h.finish();
  assert.equal(resolve.mock.calls.length, 1);
  h.assertReceipt();
  assert.equal(h.binding().executor.retainedAttempts().some(attemptUnresolved), false);
  assert.equal(h.controller().locked, false);
  assert.equal(h.controller().save.state, "idle");
});

it("clears the protected draft and keeps the command locked when authority changes during recovery", async () => {
  const h = await holdRecovery();
  const original = h.binding();
  assert.ok(h.controller().draft.sharepointOnboardingRosterUrl);
  assert.equal(h.controller().dirtyCount, 1);
  await h.replaceAuthority();
  assert.equal(original.executor.isCurrentAuthority(original.scope), false);
  await h.flush();
  await h.finish();
  await h.render();
  assert.equal(original.executor.retainedAttempts().some(attemptUnresolved), true);
  assert.equal(h.controller().locked, true);
  assert.deepEqual(h.controller().draft, {});
  assert.ok(h.controller().verification);
  assert.equal(h.controller().verification?.retry, undefined);
  await h.remount();
  assert.ok(h.controller().verification);
  assert.equal(h.controller().verification?.retry, undefined);
  await h.flush();
  assert.equal(h.current.mock.calls.length, 1);
  assert.equal(h.controller().locked, true);
  assert.equal(h.sent.length, 1);
});

it("cancels the stalled credential read and holds the lost save without a receipt", async () => {
  let reads = 0, aborts = 0;
  const h = await mountRecovery(signal => {
    if (++reads > 1) return undefined;
    signal?.addEventListener("abort", () => { aborts++; }, { once: true });
    return new Promise(() => undefined);
  });
  await act(async () => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/recovered"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await h.action(() => h.controller().submit());
    await act(async () => { await vi.advanceTimersByTimeAsync(3400); });
    assert.equal(aborts, 1);
    assert.equal(reads, 1);
    assert.equal(h.controller().locked, true);
    assert.equal(h.controller().verification?.retry, undefined);
    await h.remount();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    assert.equal(reads, 2);
    assert.equal(h.controller().locked, true);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.problems, []);
  } finally { vi.useRealTimers(); }
});

it("clears a credential without claiming refusal or resending when no read succeeds", async () => {
  const h = await mountRecovery(async () => { throw new Error("offline"); });
  await act(async () => h.controller().update("ucpathPassword", "synthetic-password"));
  await h.action(() => h.controller().submit());
  await held(h);
  assert.deepEqual(h.problems, []);
  assert.equal(h.controller().verification?.title, "Could not confirm the save");
  assert.equal(h.controller().dirtyCount, 0);
  const { executor, scope } = h.binding();
  const attempt = executor.retainedAttempts().find(attemptUnresolved);
  assert.ok(attempt);
  const replay = await executor.replay(attempt.request.commandId, { scope, readback: async () => assert.fail("unexpected replay") });
  assert.equal(replay.kind, "refused");
  const check = await executor.check(attempt.request.commandId, {
    scope, observe: async () => assert.fail("unexpected observation"), readback: async () => assert.fail("unexpected readback"),
  });
  assert.equal(check.kind, "refused");
  assert.equal(executor.retainedAttempts().some(attemptUnresolved), true);
  await h.action(() => h.controller().submit());
  assert.equal(h.sent.length, 1);
});

it.each(["current", "replaced"])("verifies recovery settled between render and adoption with %s authority", async authority => {
  const h = await holdRecovery(true);
  const { executor, scope } = h.binding();
  const retained = executor.retainedAttempts().find(attemptUnresolved);
  assert.ok(retained);
  const resolve = vi.spyOn(executor, "resolve");
  const fresh = Promise.withResolvers<EditableSettingsWire>();
  h.current.mockReturnValueOnce(fresh.promise);
  await h.remount(() => {
    assert.equal(h.controller().locked, true);
    assert.equal(executor.resolve(retained.request.commandId, true, scope, h.authority.read())?.kind, "confirmed");
  });
  await h.flush();
  assert.equal(h.current.mock.calls.length, 2);
  h.assertReceipt();
  assert.equal(h.controller().locked, true);
  await h.finish();
  assert.deepEqual(h.accepted, []);
  if (authority === "replaced") await h.replaceAuthority();
  await act(async () => { fresh.resolve(h.authority.read()); });
  assert.deepEqual(h.accepted, authority === "current" ? [1] : []);
  assert.equal(h.controller().locked, authority === "replaced");
  if (authority === "replaced") {
    await h.remount();
    assert.ok(h.controller().verification);
    assert.equal(h.controller().verification?.retry, undefined);
    assert.equal(h.controller().locked, true);
    assert.equal(h.current.mock.calls.length, 2);
    assert.deepEqual(h.accepted, []);
  }
  assert.equal(resolve.mock.calls.length, 1);
  assert.equal(h.sent.length, 1);
});

it("holds a confirmed in-flight save when the reopened editor cannot verify it", async () => {
  const dispatched = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let reads = 0;
  const h = await mountRecovery(() => ++reads === 1 ? undefined : Promise.reject(new Error("offline")));
  h.restoreReply();
  h.beforeEffect(() => {
    dispatched.resolve();
    return resume.promise;
  });
  await h.action(() => h.controller().update("sharepointOnboardingRosterUrl", "https://example.test/verify"));
  await act(async () => {
    h.controller().submit();
    await dispatched.promise;
  });
  await h.remount();
  const { executor } = h.binding();
  const retained = executor.retainedAttempts().find(attemptUnresolved);
  assert.ok(retained);
  await act(async () => {
    resume.resolve();
    await executor.whenSettled(retained.request.commandId);
  });
  assert.equal(executor.retainedAttempts()[0]?.outcome?.kind, "confirmed");
  assert.equal(reads, 2);
  assert.deepEqual(h.accepted, []);
  assert.equal(h.controller().locked, true);
  assert.equal(h.controller().save.state, "unconfirmed");
  const retry = h.controller().verification?.retry;
  assert.ok(retry);
  await h.replaceAuthority();
  assert.equal(h.controller().verification?.retry, undefined);
  await h.action(retry);
  await h.remount();
  assert.ok(h.controller().verification);
  assert.equal(h.controller().verification?.retry, undefined);
  await h.action(retry);
  assert.equal(reads, 2);
  assert.deepEqual(h.accepted, []);
  assert.equal(h.controller().locked, true);
  assert.equal(h.sent.length, 1);
});

it("stops recovery reads when the first read rejects after authority replacement", async () => {
  const h = await holdRecovery();
  const { executor } = h.binding();
  await h.replaceAuthority();
  await act(async () => {
    h.reject(new Error("offline"));
    await vi.advanceTimersByTimeAsync(3000);
  });
  assert.equal(h.current.mock.calls.length, 1);
  assert.equal(executor.retainedAttempts().some(attemptUnresolved), true);
  assert.deepEqual(h.accepted, []);
  assert.deepEqual(h.problems, []);
  assert.equal(h.controller().locked, true);
  assert.equal(h.sent.length, 1);
});

it("keeps a negative recovery settlement uncertain when the adoption read fails", async () => {
  const h = await holdRecovery();
  const { executor, scope } = h.binding();
  const retained = executor.retainedAttempts().find(attemptUnresolved);
  assert.ok(retained);
  const resolve = vi.spyOn(executor, "resolve");
  h.current.mockImplementationOnce(async () => { throw new Error("offline"); });
  await h.remount(() => {
    assert.equal(executor.resolve(retained.request.commandId, false, scope), undefined);
  });
  await h.changeDay();
  await h.flush();
  assert.deepEqual(h.problems, []);
  assert.equal(h.controller().verification?.title, "Could not confirm the save");
  assert.equal(h.controller().locked, true);
  assert.deepEqual(h.accepted, []);
  await act(async () => h.reject(new Error("offline")));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  assert.equal(h.current.mock.calls.length, 2);
  assert.equal(resolve.mock.calls.length, 1);
  assert.equal(h.sent.length, 1);
});

it("retains the applied receipt when the current day verifies recovery", () => checkDayRecovery(true));
it("holds a lost reply after the current day reads the saved value", () => checkDayRecovery(false));

async function checkDayRecovery(receipt: boolean) {
  const h = await holdRecovery(receipt);
  const fresh = Promise.withResolvers<EditableSettingsWire>();
  h.current.mockReturnValueOnce(fresh.promise);
  const resolve = vi.spyOn(h.binding().executor, "resolve");
  await h.changeDay();
  await h.flush();
  assert.equal(h.current.mock.calls.length, 2);
  await h.finish();
  assert.deepEqual(h.accepted, []);
  assert.equal(h.controller().locked, true);
  assert.equal(resolve.mock.calls.length, 0);
  await act(async () => fresh.resolve(h.authority.read()));
  assert.deepEqual(h.accepted, [0]);
  h.assertReceipt();
  assert.equal(h.controller().locked, !receipt);
  assert.equal(resolve.mock.calls.length, receipt ? 1 : 0);
  assert.equal(h.sent.length, 1);
}
