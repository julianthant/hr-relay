import { FIXTURE_EDITABLE_SETTINGS } from "../../../support/helpers/dashboard/mock-world/fixture-settings.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { syntheticSettingsAuthority } from "../../../support/helpers/dashboard/settings-harness.js";
import { ProtectedSettingsApplyInputSchema } from "../../../../src/models/config/protected-settings.js";
import { ProtectedSettingsCommandRequestSchema, SettingsCommandRequestSchema, deriveSettingsCommandFingerprint } from "../../../../src/rules/commands/commands.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, vi } from "vitest";
import { createDashboardClient, createRowStore, type DashboardClient, type RowStoreWriter } from "../../../../src/dashboard/client/index.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { EditableSettingsWireSchema } from "../../../../src/models/dashboard/settings-editor.js";
import { StreamRowSchema } from "../../../../src/models/dashboard/subscription.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { SettingsPage, type SettingsPageProps } from "../../../../src/dashboard/surfaces/settings/settings.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const DOCUMENT = FIXTURE_EDITABLE_SETTINGS;

let root: Root | undefined;
let host: HTMLElement | undefined;
let streamRows: RowStoreWriter | undefined;
const authorities: Awaited<ReturnType<typeof syntheticSettingsAuthority>>[] = [];

afterEach(async () => {
  if (root !== undefined) act(() => { root?.unmount(); });
  host?.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const authority of authorities.splice(0)) await authority.close();
  root = undefined;
  host = undefined;
  streamRows = undefined;
});

const JOB_END_DATE = `annualDates.FY${String(DOCUMENT.currentFiscalYear)}.jobEndDate`;

function documentWithJobEnd(date: string, revision = DOCUMENT.revision) {
  const saved = { source: "settings", validity: "valid", settingsValue: date, effectiveValue: date, activeValue: date } as const;
  const sections = DOCUMENT.sections.map(section => ({ ...section, leaves: section.leaves.map(leaf => leaf.path === JOB_END_DATE ? { ...leaf, ...saved } : leaf) }));
  const { runtimeStatus } = DOCUMENT;
  assert.ok(runtimeStatus.state === "current");
  const identity = { ...runtimeStatus.identity, settingsRevision: revision };
  return EditableSettingsWireSchema.parse({ ...DOCUMENT, revision, sections, runtimeStatus: { ...runtimeStatus, identity } });
}

async function savedJobEndDate(date: string, options: MountOptions = {}, mode: "confirmed" | "held" | "refused" = "confirmed") {
  const applied: unknown[] = [];
  const transport = await settingsClient(applied, mode, documentWithJobEnd(date));
  const page = await mountSettingsPage(transport.client, "general", options);
  const row = page.querySelector<HTMLElement>(`[data-settings-path="${JOB_END_DATE}"]`) ?? assert.fail("Settings has no job end date");
  const part = (type: string) => row.querySelector<HTMLElement>(`[role="spinbutton"][data-type="${type}"]`) ?? assert.fail(`the job end date has no ${type}`);
  const shown = () => ["month", "day", "year"].map(type => part(type).textContent).join("/");
  const sent = () => applied.map(command => SettingsCommandRequestSchema.parse(command).payload.patch);
  assert.equal(shown(), date);
  const saveElsewhere = (next: string) => {
    streamRows?.apply([StreamRowSchema.parse({ model: "settings", key: "editable", value: { state: "available", value: documentWithJobEnd(next, PositiveIntSchema.parse(DOCUMENT.revision + 1)) } })]);
  };
  return { page, part, shown, sent, saveElsewhere, release: transport.release };
}

async function settingsClient(applied: unknown[], mode: "confirmed" | "held" | "lost" | "refused" = "confirmed", served = DOCUMENT) {
  const authority = await syntheticSettingsAuthority();
  authorities.push(authority);
  let stored = false;
  const rows = createRowStore();
  streamRows = rows;
  let release!: () => void;
  const responseReady = mode === "held" ? new Promise<void>(resolve => { release = resolve; }) : Promise.resolve();
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:43210", fetchImpl: async (url, init) => {
    if (url.endsWith("/settings/editable")) return new Response(JSON.stringify(stored || mode === "lost" ? authority.read() : served), { status: 200 });
    if (url.endsWith("/commands") && typeof init?.body === "string") {
      const request: unknown = JSON.parse(init.body);
      applied.push(request);
      if (mode === "lost") {
        const command = ProtectedSettingsCommandRequestSchema.parse(request);
        const result = authority.credentials.apply(ProtectedSettingsApplyInputSchema.parse({
          ...command.payload, commandId: command.commandId, commandFingerprint: deriveSettingsCommandFingerprint(command),
          expectedRevision: command.target.expectedRevision, updatedAt: command.requestedAt,
        }));
        assert.equal(result.state, "applied");
        throw new Error("synthetic-uncertain");
      }
      if (mode === "refused") {
        const { commandId } = SettingsCommandRequestSchema.parse(request);
        return new Response(JSON.stringify({ state: "rejected", commandId, code: "not-editable", message: "synthetic-refusal" }), { status: 422 });
      }
      const result = authority.execute(request);
      stored = true;
      if (result.state === "applied" && result.settingsRevision !== undefined) {
        rows.apply([StreamRowSchema.parse({ model: "settings", key: "editable", value: { state: "available", value: authority.read() } })]);
      }
      await responseReady;
      return new Response(JSON.stringify(result), { status: 200 });
    }
    throw new Error("unexpected-settings-editor-request");
  } });
  return { client, authority, rows, release: () => { release(); } };
}

type MountOptions = Partial<SettingsPageProps["navigation"] & SettingsPageProps["profile"]>;

function settingsPage(section: string, options: MountOptions = {}) {
  const { profileName = "Synthetic Operator", accountPage, ...navigation } = options;
  return createElement(SettingsPage, {
    navigation: { onClose: () => undefined, onSection: () => undefined, ...navigation, section },
    profile: { actorId: "local-operator", profileName, descriptorFingerprint: "d".repeat(64), ...(accountPage === undefined ? {} : { accountPage }) },
  });
}

async function mountSettingsPage(client: DashboardClient, section: string, options: MountOptions = {}) {
  const nowIso = "2026-08-28T18:00:00.000Z";
  const element = document.createElement("div");
  host = element;
  document.body.append(element);
  await act(async () => {
    root = createRoot(element);
    root.render(createElement(ToastProvider, { children: createElement(DashboardClientProvider, { client,
      children: createElement(FixtureCommandBinding, { actorId: "local-operator", nowIso, ...(streamRows === undefined ? {} : { rows: streamRows }),
        children: settingsPage(section, options),
      }),
    }) }));
  });
  await act(async () => undefined);
  return element;
}

function button(name: string): HTMLButtonElement {
  const found = [...(host?.querySelectorAll("button") ?? [])].find((candidate) => candidate.textContent === name || candidate.getAttribute("aria-label") === name);
  if (!(found instanceof HTMLButtonElement)) throw new Error(`missing ${name} button`);
  return found;
}

function overlayButton(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === name || candidate.getAttribute("aria-label") === name);
  if (!(found instanceof HTMLButtonElement)) throw new Error(`missing ${name} overlay button`);
  return found;
}

function mountReopenable(client: DashboardClient, page?: () => ReturnType<typeof createElement>) {
  host = document.createElement("div"); document.body.append(host);
  const element = host;
  return async (open: boolean, nowIso = "2026-08-28T18:00:00.000Z", requestKey = 0) => { await act(async () => {
    root ??= createRoot(element);
    root.render(createElement(ToastProvider, { children: createElement(DashboardClientProvider, { client,
      children: createElement(FixtureCommandBinding, { actorId: "local-operator", nowIso, requestKey,
        children: open ? page?.() ?? settingsPage("general") : null }) }) }));
  });
  await act(async () => undefined); };
}

async function mountSurface(client: DashboardClient, Surface: () => ReturnType<typeof createElement> | null) {
  host = document.createElement("div"); document.body.append(host);
  await act(async () => { root = createRoot(host!); root.render(createElement(DashboardClientProvider, { client, children: createElement(FixtureCommandBinding, { actorId: "local-operator", children: createElement(Surface) }) })); });
  return host;
}

export { DOCUMENT, JOB_END_DATE, authorities, button, host, mountReopenable, mountSettingsPage, mountSurface, overlayButton, root, savedJobEndDate, settingsClient };

export async function passwordSave(mode: "lost" | "applied") {
  const { authority, rows } = await settingsClient([]);
  const revision = authority.credentials.read().revision;
  const counts = { writes: 0, reads: 0 };
  let available = true;
  const client = createDashboardClient({ baseUrl: "http://relay.story.test", fetchImpl: async (url, init) => {
    if (url.endsWith("/commands") && typeof init?.body === "string") {
      counts.writes++;
      available = false;
      const request = ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body));
      if (mode === "lost") throw new TypeError("lost");
      return Response.json(authority.execute(request));
    }
    if (!url.endsWith("/settings/editable")) throw new Error("unexpected-settings-editor-request");
    if (counts.writes) counts.reads++;
    const doc = authority.read();
    return Response.json(available ? doc : { ...doc, protectedSettings: { state: "unknown", rows: doc.protectedSettings.rows, reason: "credential-store-unavailable" } });
  } });
  const page = await mountSettingsPage(client, "account", { accountPage: {
    values: {}, details: async () => { throw new Error("unexpected"); },
  } });
  const field = () => document.querySelector<HTMLInputElement>('input[name="ucpathPassword"]');
  await act(async () => button("Edit UCSD password").click());
  const input = field();
  assert.ok(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "synthetic-pencil-secret");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(window.dispatchEvent(new Event("beforeunload", { cancelable: true })), false);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => overlayButton("Save").click());
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  return { authority, rows, page, field, counts, revision, restore: () => { available = true; } };
}
