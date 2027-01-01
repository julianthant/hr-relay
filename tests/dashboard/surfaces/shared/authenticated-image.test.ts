// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, startTransition } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it, vi } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { useAuthenticatedImage, type AuthenticatedImage } from "../../../../src/dashboard/surfaces/shared/authenticated-image.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });

type Resource = { url: string; release: () => void };
type Pending = { url: string; signal: AbortSignal; resolve: (value: Resource) => void; reject: (error: Error) => void };
function setup(transitionReplies = false) {
  const pending: Pending[] = [];
  const fetchAuthenticatedResource = vi.fn((url: string, signal: AbortSignal) => {
    const reply = new Promise<Resource>((resolve, reject) => pending.push({ url, signal, resolve, reject }));
    return transitionReplies ? { then(receive: (value: Resource) => void, refuse: (error: unknown) => void) {
      return reply.then(value => startTransition(() => receive(value)), refuse);
    } } : reply;
  });
  const client = { fetchAuthenticatedResource } as unknown as DashboardClient;
  let latest: AuthenticatedImage | undefined;
  function Probe({ source, attempt, withheld }: { source: string; attempt: number; withheld: boolean }) {
    latest = useAuthenticatedImage(source, attempt, withheld);
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const update = (source: string, withheld: boolean, attempt: number) => root?.render(createElement(DashboardClientProvider, {
    client, children: createElement(Probe, { source, withheld, attempt }),
  }));
  const render = (source: string, withheld = false, attempt = 0) => act(async () => update(source, withheld, attempt));
  return { pending, client, render, update, latest: () => latest };
}
const resource = (url: string) => ({ url, release: vi.fn() });

describe("authenticated image", () => {
  it("loads a protected resource as an object URL and releases it on unmount", async () => {
    const h = setup();
    await h.render("/artifacts/v1/one");
    assert.deepEqual(h.latest(), { src: undefined, failed: false });
    const one = resource("blob:one");
    await act(async () => h.pending[0].resolve(one));
    assert.deepEqual(h.latest(), { src: "blob:one", failed: false });
    await act(async () => root?.unmount()); root = undefined;
    assert.equal(one.release.mock.calls.length, 1);
  });
  it("discards a queued capture settlement when a synchronous hide retires its URL", async () => {
    const h = setup(true), source = "/artifacts/v1/one";
    await h.render(source);
    const release = vi.fn(), readUrl = vi.fn(() => "blob:retired");
    const pending = h.pending[0];
    await act(async () => {
      pending.resolve({ get url() { return readUrl(); }, release });
      await Promise.resolve();
      assert.equal(readUrl.mock.calls.length, 1);
      assert.deepEqual(h.latest(), { src: undefined, failed: false });
      flushSync(() => h.update(source, true, 0));
      assert.equal(pending.signal.aborted, true);
      assert.equal(release.mock.calls.length, 1);
    });
    assert.deepEqual(h.latest(), { src: undefined, failed: false });
    assert.equal(h.pending.length, 1);

    await h.render(source);
    const current = resource("blob:current");
    await act(async () => h.pending[1].resolve(current));
    assert.deepEqual(h.latest(), { src: current.url, failed: false });
    await h.render(source, true);
    assert.equal(h.pending.length, 2);
    assert.equal(current.release.mock.calls.length, 0);
    assert.deepEqual(h.latest(), { src: current.url, failed: false });

    await h.render(source, true, 1);
    assert.equal(current.release.mock.calls.length, 1);
    assert.deepEqual(h.latest(), { src: undefined, failed: false });
    assert.equal(h.pending.length, 2);
    await h.render(source, false, 1);
    assert.equal(h.pending.length, 3);
    assert.equal(release.mock.calls.length, 1);
  });

  it("fences stale results and releases the previous object URL when the source changes", async () => {
    const h = setup();
    await h.render("/artifacts/v1/one");
    const one = resource("blob:one"), two = resource("blob:two");
    await h.render("/artifacts/v1/two");
    assert.equal(h.pending[0].signal.aborted, true);
    await act(async () => h.pending[0].resolve(one));
    assert.equal(one.release.mock.calls.length, 1);
    assert.deepEqual(h.latest(), { src: undefined, failed: false });
    await act(async () => h.pending[1].resolve(two));
    assert.deepEqual(h.latest(), { src: "blob:two", failed: false });
    await h.render("/artifacts/v1/three");
    assert.equal(two.release.mock.calls.length, 1);
  });
  it("reports failure only for the current source", async () => {
    const h = setup();
    await h.render("/api/v1/runs/r/ocr/pages/1?revision=1");
    await act(async () => h.pending[0].reject(new Error("refused")));
    assert.deepEqual(h.latest(), { src: undefined, failed: true });
    await h.render("/api/v1/runs/r/ocr/pages/2?revision=1");
    assert.deepEqual(h.latest(), { src: undefined, failed: false });
  });
  it("passes non-dashboard URLs through without fetching", async () => {
    const h = setup();
    await h.render("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E");
    assert.equal(h.latest()?.src, "data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E");
    await h.render("/logs-preview/form.svg");
    assert.equal(h.latest()?.src, "/logs-preview/form.svg");
    assert.equal((h.client.fetchAuthenticatedResource as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 0);
  });
  it("refuses an invalid source without handing it to the image element", async () => {
    const h = setup();
    await h.render("http://[");
    assert.deepEqual(h.latest(), { src: undefined, failed: true });
    assert.equal(h.pending.length, 0);
  });
});
