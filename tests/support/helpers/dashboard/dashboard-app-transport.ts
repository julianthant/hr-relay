import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../../src/dashboard/state/person-preferences-model.js";
import type { DashboardDayWire } from "../../../../src/models/dashboard/projection.js";
import { createFixtureBff } from "./fixture-bff.js";
import { loadLazyPages } from "./lazy-pages.js";
import { FIXTURE_DAY_WIRE } from "./mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "./mock-world/workflow-composition.js";
import { FIXTURE_ACTIVE_PROFILE_STATE } from "./profiles/fixture-profile-setup.js";

type FixtureOptions = {
  boot?: Promise<Response>;
  bootFailure?: boolean;
  delayDay?: boolean;
  search?: string;
  settingsRead?: () => unknown;
  command?: (body: unknown) => Promise<Response>;
  workflowComposition?: typeof MOCK_WORKFLOW_COMPOSITION;
  accountless?: boolean;
  preferences?: ReturnType<typeof createPersonPreferences>;
};

type FixtureRequest = { url: string; resume?: string | null };
type MountLifecycle = {
  disposers: (() => void | Promise<void>)[];
  root?: Root;
};

export async function settle() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
}

function fixtureClient({ options, requests, streamResponse, isOpen }: {
  options: FixtureOptions;
  requests: FixtureRequest[];
  streamResponse: (signal?: AbortSignal | null) => Response;
  isOpen: () => boolean;
}) {
  const { app } = createFixtureBff();
  return createDashboardClient({ baseUrl: 'http://fault.test', fetchImpl: async (url, init) => {
    const headers = new Headers(init?.headers);
    requests.push({ url, resume: headers.get('last-event-id') });
    if (url.endsWith('/bootstrap')) {
      if (options.boot) return options.boot;
      if (options.bootFailure) return Response.json({ code: 'FIXTURE_UNAVAILABLE', message: 'Synthetic boot unavailable' }, { status: 503 });
    }
    if (options.accountless === true && url.endsWith("/profile/state")) return Response.json({ ...FIXTURE_ACTIVE_PROFILE_STATE, account: undefined });
    if (url.endsWith("/settings/editable") && options.settingsRead !== undefined) return Response.json(await options.settingsRead());
    if (url.includes('/events/v1?')) return streamResponse(init?.signal);
    assert(isOpen(), 'no request after fixture disposal');
    if (url.endsWith('/commands') && options.command !== undefined) {
      if (typeof init?.body !== "string") throw new Error("fixture command body missing");
      return options.command(JSON.parse(init.body) as unknown);
    }
    return app.request(url, init);
  } });
}

async function mountDashboardTransport(lifecycle: MountLifecycle, options: FixtureOptions = {}) {
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const requests: FixtureRequest[] = [];
  let open = true;
  const publish = (stream: ReadableStreamDefaultController<Uint8Array>, message: unknown) => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(message)}\n\n`));
  let cursor = 0;
  const snapshot = (stream: ReadableStreamDefaultController<Uint8Array>, day: DashboardDayWire) => {
    cursor = Number(String(day.snapshotCursor).slice('pc:'.length));
    publish(stream, { type: 'hello', wireVersion: 1, descriptorHash: day.descriptorHash, projectionGeneration: day.projectionGeneration, cursor: day.snapshotCursor });
    publish(stream, { type: 'snapshot', topic: 'dashboard-day', rows: [], cursor: day.snapshotCursor, position: 0, payload: day });
  };
  const streamResponse = (signal?: AbortSignal | null) => new Response(
    new ReadableStream<Uint8Array>({ start(controller) {
      streams.push(controller);
      if (!options.delayDay) snapshot(controller, FIXTURE_DAY_WIRE);
      const abort = () => {
        try { controller.close(); } catch { /* An explicit disconnect may close the fixture stream before abort. */ }
      };
      signal?.addEventListener('abort', abort, { once: true });
      lifecycle.disposers.push(() => signal?.removeEventListener('abort', abort));
    } }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
  const client = fixtureClient({ options, requests, streamResponse, isOpen: () => open });
  window.history.replaceState(null, '', `/?day=${FIXTURE_DAY_WIRE.day}${options.search ? `&${options.search}` : ""}`);
  const preview = options.preferences ?? createPersonPreferences("preview");
  const host = document.createElement("div");
  document.body.append(host);
  await loadLazyPages();
  const root = createRoot(host);
  lifecycle.root = root;
  const workflowComposition = options.workflowComposition ?? MOCK_WORKFLOW_COMPOSITION;
  await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition, previewPreferences: preview }) })));
  await settle();
  lifecycle.disposers.push(() => { open = false; });
  return { host, requests, streams,
    deliver: async (day: DashboardDayWire, index = streams.length - 1) => { await act(async () => snapshot(streams[index], day)); await settle(); },

    stop: async () => { await act(async () => publish(streams.at(-1)!, "malformed")); await settle(); },
    disconnect: async () => { await act(async () => streams.at(-1)!.error(new Error('Synthetic disconnect'))); await settle(); },

    settingsRow: (value: unknown) => {
      const stream = streams.at(-1); assert(stream, 'no stream to carry the settings row');
      cursor += 1;
      publish(stream, { type: 'change', topic: 'dashboard-day', after: `pc:${String(cursor - 1)}`, cursor: `pc:${String(cursor)}`, position: 0,
        rows: [{ model: 'settings', key: 'editable', value: { state: 'available', value } }] });
    },
    stale: async (day: DashboardDayWire) => { await act(async () => publish(streams.at(-1)!, { type: 'snapshot', topic: 'dashboard-day', rows: [], cursor: day.snapshotCursor, position: 0, payload: day })); await settle(); },
  };
}

export function createDashboardAppTransport() {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const lifecycle: MountLifecycle = { disposers: [] };

  const dispose = async () => {
    await act(async () => {
      lifecycle.root?.unmount();
      delete lifecycle.root;
      for (const disposer of lifecycle.disposers.splice(0)) await disposer();
    });
    document.body.replaceChildren();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  };

  return {
    mount: (options?: FixtureOptions) => mountDashboardTransport(lifecycle, options),
    disposers: lifecycle.disposers,
    dispose,
  };
}
