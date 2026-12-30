// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { createDashboardClient, type DashboardClient } from "../../../../../src/dashboard/client/index.js";
import { SettingsPage } from "../../../../../src/dashboard/surfaces/settings/settings.js";
import { ProtectedSettingsCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { syntheticSettingsAuthority } from "../../../../support/helpers/dashboard/settings-harness.js";
import { button, host, mountReopenable } from "../settings.editor-harness.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function credentialsPage(client: DashboardClient) {
  const render = mountReopenable(client, () => createElement(SettingsPage, {
    navigation: { section: "credentials", onClose: () => undefined, onSection: () => undefined },
    profile: { actorId: "local-operator", profileName: "Synthetic Operator", descriptorFingerprint: "d".repeat(64) },
  }));
  const field = () => host?.querySelector<HTMLInputElement>('input[name="ucpathUserId"]') ?? assert.fail("missing username");
  const notice = () => host?.querySelector(".settings-save-problem")?.textContent;
  const type = (value: string) => act(async () => {
    const input = field();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = () => act(async () => field().form?.requestSubmit());
  return { render, field, notice, type, submit };
}

async function reopenCredentialSave(verify: () => Promise<void>, mode: "confirmed" | "pending" | "lost" = "confirmed", staleReads = [3], previous?: string) {
  const authority = await syntheticSettingsAuthority();
  cleanups.push(authority.close);
  if (previous) assert.equal(authority.protectedApply({ ucpathUserId: { set: previous } }).state, "applied");
  const before = authority.read();
  const revision = authority.credentials.read().revision;
  const resume = Promise.withResolvers<void>();
  const counts = { writes: 0, readsAfterWrite: 0 };
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    if (url.endsWith("/commands") && typeof init?.body === "string") {
      counts.writes++;
      await resume.promise;
      const result = authority.execute(ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body)));
      if (mode === "lost") throw new Error("lost reply");
      return Response.json(result);
    }
    if (!url.endsWith("/settings/editable")) throw new Error("unexpected request");
    if (authority.credentials.read().revision === revision) return Response.json(before);
    const readsAfterWrite = ++counts.readsAfterWrite;
    if (readsAfterWrite === (mode === "lost" ? 1 : 2)) await verify();
    return Response.json(staleReads.includes(readsAfterWrite) ? before : authority.read());
  } });
  const { render, field, notice, type, submit } = credentialsPage(client);
  await render(true);
  await type("synthetic-reopened");
  await submit();
  assert.equal(counts.writes, 1);
  await render(false);
  await render(true);
  assert.equal(field().disabled, true);
  const finish = async () => { await act(async () => resume.resolve()); };
  if (mode === "lost") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  if (mode !== "pending") await finish();
  if (mode === "lost") await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  assert.equal(counts.readsAfterWrite, mode === "pending" ? 0 : mode === "lost" ? 1 : 2);
  return { authority, revision, counts, field, notice, render, finish };
}

it("keeps reopened credentials locked through failed and mismatched verification until Retry reads the saved revision", async () => {
  const { authority, revision, counts, field, notice } = await reopenCredentialSave(async () => { throw new Error("offline"); });
  assert.equal(notice(), "Could not confirm the save");
  assert.equal(field().disabled, true);
  const first = host?.querySelector(".settings-save-problem");
  assert.ok(first);
  await act(async () => button("Retry").click());
  assert.equal(first.isConnected, false);
  assert.equal(counts.readsAfterWrite, 3);
  assert.equal(notice(), "Could not confirm the save");
  assert.equal(field().disabled, true);
  await act(async () => button("Retry").click());
  assert.equal(counts.readsAfterWrite, 4);
  assert.equal(notice(), undefined);
  assert.equal(field().disabled, false);
  assert.equal(field().value, "synthetic-reopened");
  assert.equal(authority.credentials.read().revision, revision + 1);
  assert.equal(authority.credentials.read().entries.ucpathUserId?.value, "synthetic-reopened");
  assert.equal(counts.writes, 1);
});

it.each(["pending", "failed"])("explains the credential hold across visits when authority changes with %s verification", async phase => {
  const read = Promise.withResolvers<void>();
  const { authority, revision, counts, field, notice, render } = await reopenCredentialSave(async () => {
    if (phase === "failed") throw new Error("offline");
    await read.promise;
  });
  const retry = phase === "failed" ? button("Retry") : undefined;
  if (phase === "failed") assert.ok(retry);
  const replacement = "2026-08-28T18:01:00.000Z";
  const held = (readsAfterWrite: number) => {
    assert.equal(notice(), "The dashboard changed before the result could be confirmed.");
    assert.equal(host?.querySelector(".settings-save-problem button") === null, true);
    assert.equal(field().disabled, true);
    assert.deepEqual(counts, { writes: 1, readsAfterWrite });
    assert.equal(authority.credentials.read().revision, revision + 1);
    assert.equal(authority.credentials.read().entries.ucpathUserId?.value, "synthetic-reopened");
  };
  await render(true, replacement);
  held(3);
  await act(async () => retry?.click());
  held(3);
  await render(false, replacement);
  await render(true, replacement);
  held(4);
  await act(async () => read.resolve());
  held(4);
});

it("ignores an earlier day’s matching credential verification until the current day verifies", async () => {
  const read = Promise.withResolvers<void>();
  const { authority, revision, counts, field, notice, render } = await reopenCredentialSave(() => read.promise, "confirmed", [3, 4]);
  const previous = field().value;
  await render(true, undefined, 1);
  const held = () => {
    assert.equal(notice(), "Could not confirm the save");
    assert.equal(field().disabled, true);
    assert.equal(field().value, previous);
    assert.deepEqual(counts, { writes: 1, readsAfterWrite: 4 });
  };
  held();
  await act(async () => read.resolve());
  held();
  await act(async () => button("Retry").click());
  assert.equal(notice(), undefined);
  assert.equal(field().disabled, false);
  assert.equal(field().value, "synthetic-reopened");
  assert.equal(authority.credentials.read().revision, revision + 1);
  assert.deepEqual(counts, { writes: 1, readsAfterWrite: 5 });
});

it.each(["pending", "lost"] as const)("explains a %s credential reply across replacement and reopening", async mode => {
  const read = Promise.withResolvers<void>();
  const { authority, revision, counts, field, notice, render, finish } = await reopenCredentialSave(() => read.promise, mode, [2, 3], "synthetic-previous");
  const replacement = "2026-08-28T18:01:00.000Z";
  const held = () => {
    assert.equal(notice(), "The dashboard changed before the result could be confirmed.");
    assert.equal(host?.querySelector(".settings-save-problem button") === null, true);
    assert.equal(field().disabled, true);
    assert.equal(field().value, "");
    assert.equal(counts.writes, 1);
  };
  await render(true, replacement);
  held();
  await render(false, replacement);
  await finish();
  if (mode === "pending") assert.deepEqual(counts, { writes: 1, readsAfterWrite: 0 });
  await act(async () => read.resolve());
  await render(true, replacement);
  held();
  assert.equal(authority.credentials.read().revision, revision + 1);
  assert.equal(authority.credentials.read().entries.ucpathUserId?.value, "synthetic-reopened");
  assert.equal(counts.readsAfterWrite, mode === "pending" ? 1 : 3);
});

it("follows a pending credential reply after a day change without another save", () => followDayChange("pending"));
it("holds a lost credential reply after a day change without another save", () => followDayChange("lost"));

async function followDayChange(mode: "pending" | "lost") {
  const read = Promise.withResolvers<void>();
  const { authority, revision, counts, field, notice, render, finish } = await reopenCredentialSave(() => read.promise, mode, []);
  await render(true, undefined, 1);
  assert.equal(field().disabled, true);
  assert.equal(host?.querySelector(".settings-save-problem button") === null, true);
  if (mode === "pending") await finish();
  assert.deepEqual(counts, { writes: 1, readsAfterWrite: 2 });
  assert.equal(field().disabled, true);
  await act(async () => read.resolve());
  if (mode === "lost") {
    assert.equal(field().disabled, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    assert.equal(notice(), "Could not confirm the save");
    assert.equal(host?.querySelector(".settings-save-problem button") === null, true);
  }
  assert.equal(field().disabled, mode === "lost");
  assert.equal(field().value, "synthetic-reopened");
  if (mode === "pending") assert.equal(notice(), undefined);
  assert.equal(authority.credentials.read().revision, revision + 1);
  assert.deepEqual(counts, { writes: 1, readsAfterWrite: mode === "pending" ? 2 : 3 });
}

async function unlandedCredentialSave(outcome: "rejected" | "conflicting", unlanded = 1) {
  const authority = await syntheticSettingsAuthority();
  cleanups.push(authority.close);
  assert.equal(authority.protectedApply({ ucpathUserId: { set: "synthetic-stored" } }).state, "applied");
  const replies = Array.from({ length: unlanded }, () => Promise.withResolvers<void>());
  const counts = { writes: 0, reads: 0 };
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    if (url.endsWith("/settings/editable")) {
      counts.reads++;
      return Response.json(authority.read());
    }
    if (!url.endsWith("/commands") || typeof init?.body !== "string") throw new Error("unexpected request");
    const command = ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body));
    const reply = replies[counts.writes++];
    if (!reply) return Response.json(authority.execute(command));
    await reply.promise;
    if (outcome === "rejected") return Response.json({ state: "rejected", commandId: command.commandId, code: "not-editable", message: "Synthetic refusal" });
    assert.equal(authority.protectedApply({ ucpathUserId: { set: counts.writes > 1 ? "synthetic-newest" : "synthetic-newer" } }).state, "applied");
    return Response.json(authority.execute(command));
  } });
  const page = credentialsPage(client);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await page.render(true);
  await page.type("synthetic-typed");
  await page.submit();
  assert.equal(counts.writes, 1);
  assert.equal(page.field().disabled, true);
  const finish = async () => {
    await act(async () => replies[counts.writes - 1]?.resolve());
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  };
  return { ...page, counts, finish, stored: () => authority.credentials.read().entries.ucpathUserId?.value };
}

it.each(["rejected", "conflicting"] as const)("keeps the typed credential of a %s save after a day change until the operator saves again", async outcome => {
  const { counts, field, finish, notice, render, stored, submit } = await unlandedCredentialSave(outcome);
  await render(true, undefined, 1);
  assert.equal(field().disabled, true);
  await finish();
  const kept = () => {
    assert.equal(notice(), "Credentials weren't saved");
    assert.equal(field().disabled, false);
    assert.equal(field().value, "synthetic-typed");
    assert.equal(stored(), outcome === "rejected" ? "synthetic-stored" : "synthetic-newer");
    assert.equal(counts.writes, 1);
  };
  kept();
  await act(async () => {
    field().focus();
    field().blur();
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  kept();
  await submit();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  assert.equal(counts.writes, 2);
  assert.equal(stored(), "synthetic-typed");
  assert.equal(notice(), undefined);
});

it.each(["rejected", "conflicting"] as const)("masks the submitted credential of a %s save once another authority is shown", async outcome => {
  const { counts, field, finish, render } = await unlandedCredentialSave(outcome);
  await render(true, "2026-08-28T18:01:00.000Z");
  const masked = () => {
    assert.equal(field().value, "");
    assert.doesNotMatch(document.body.innerHTML, /synthetic-typed/u);
    assert.equal(counts.writes, 1);
  };
  masked();
  await finish();
  masked();
});

async function hiddenConflict({ counts, finish }: Awaited<ReturnType<typeof unlandedCredentialSave>>) {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  cleanups.push(() => { visibility.mockRestore(); });
  const { reads } = counts;
  await finish();
  assert.equal(counts.reads, reads);
  return async () => {
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    return counts.reads - reads;
  };
}

it("shows the current username after a conflict in reopened Settings and reads it on return to a hidden window", async () => {
  const save = await unlandedCredentialSave("conflicting", 2);
  const { counts, field, finish, notice, render, stored, submit, type } = save;
  const reopen = async () => {
    await render(false);
    await render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    assert.equal(field().disabled, true);
  };
  const refreshed = (username: string, writes: number) => {
    assert.equal(notice(), "Credentials weren't saved");
    assert.equal(field().disabled, false);
    assert.equal(field().value, username);
    assert.equal(stored(), username);
    assert.equal(counts.writes, writes);
  };
  await reopen();
  assert.equal(field().value, "synthetic-stored");
  await finish();
  refreshed("synthetic-newer", 1);
  await type("synthetic-typed");
  await submit();
  await reopen();
  assert.equal(counts.writes, 2);
  const show = await hiddenConflict(save);
  assert.equal(await show(), 1);
  refreshed("synthetic-newest", 2);
});

it("reads nothing for a conflict in a hidden window after Settings closes", async () => {
  const save = await unlandedCredentialSave("conflicting");
  await save.render(true, undefined, 1);
  const show = await hiddenConflict(save);
  await save.render(false);
  assert.equal(await show(), 0);
  assert.equal(save.counts.writes, 1);
  await save.render(true, undefined, 1);
  assert.equal(save.field().value, "synthetic-newer");
  assert.equal(save.counts.writes, 1);
});
