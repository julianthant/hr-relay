import { onTestFinished } from "vitest";
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, AssistantModelPreferenceViewSchema } from "../../../../src/models/dashboard/assistant.js";
import { assistantHistoryServer } from "./assistant-history-server.js";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { ApplicationLifecycleSchema } from "../../../../src/models/dashboard/application-lifecycle.js";
import { FrontendBootstrapWireSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { CalendarWireSchema } from "../../../../src/models/dashboard/calendar.js";
import { DashboardDayWireSchema } from "../../../../src/models/dashboard/projection.js";
import { chatGptStatusFixture } from "../chatgpt-status-fixture.js";
import { FIXTURE_EDITABLE_SETTINGS } from "./mock-world/fixture-settings.js";
import { FIXTURE_ACTIVE_PROFILE_STATE } from "./profiles/fixture-profile-setup.js";

const FIXTURE_FINGERPRINT = "a".repeat(64);
export const APP_BOOTSTRAP = FrontendBootstrapWireSchema.parse({
  wireVersion: 1,
  appVersion: "0.1.0",
  descriptorHash: FIXTURE_FINGERPRINT,
  settingsSchemaHash: FIXTURE_FINGERPRINT,
  protectedSchemaHash: FIXTURE_FINGERPRINT,
  projectionGeneration: 1,
  actor: { id: "local-operator", label: "Local operator" },
  serverClock: { now: "2026-08-27T18:00:00.000Z", zone: "America/Los_Angeles" },
  storage: { authority: "healthy" },
  workflows: [{
    id: "fixture-workflow",
    code: "fw",
    label: "Fixture workflow",
    icon: "ClipboardCheck",
    categoryId: "operations",
    descriptorFingerprint: FIXTURE_FINGERPRINT,
    availability: { state: "available" },
    role: { kind: "standalone" },
    start: {
      enqueue: "reject-active",
      version: 1,

      readiness: { scope: "workbook-sources", state: "ready" }, requiredWorkbookFields: [],
      steps: [{
        key: "fixture-step",
        label: "Fixture step",
        includedByDefault: true,
        control: { state: "required", reason: "Fixture step is required." },
      }],
    },
  }],
});

export const APP_BOOTSTRAP_WITH_INPUT = FrontendBootstrapWireSchema.parse({ ...APP_BOOTSTRAP, workflows: (APP_BOOTSTRAP.workflows as readonly { readonly start: object }[]).map(flow => ({ ...flow,
  start: { ...flow.start, inputRun: { placeholder: "Employee ID", parser: { split: { kind: "delimited", delimiters: [",", "\n"] }, rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "eid" }] } } } })) });
const APP_DAY = DashboardDayWireSchema.parse({
  day: "2026-08-27",
  descriptorHash: FIXTURE_FINGERPRINT,
  projectionGeneration: 1,
  snapshotCursor: "pc:1",
  monthCounts: [{ day: "2026-08-26", count: 0 }, { day: "2026-08-27", count: 0 }],
  workflowCounts: [{ workflowId: "fixture-workflow", count: 0, statusCounts: [] }],
  statusCounts: [],
  queueSurfaces: [],
  workerCards: [], workerAuthority: { state: "present", members: [] },
  workerPools: [],
});

const APP_LIFECYCLE = ApplicationLifecycleSchema.parse({ runtimeGeneration: 1, state: "ready", pause: "running", targets: [], update: "installer-unavailable" });

const CALENDAR = ({ month, day }: { month: string; day: string }) => CalendarWireSchema.parse({
  month,
  day,
  today: "2026-08-27",
  authorityGeneration: 1,
  monthCounts: [],
  firstDay: null,
  lastDay: null,
  previousDay: null,
  nextDay: null,
});

export function appClient(): DashboardClient {
  const served = {
    readProfileSession: () => Promise.resolve(FIXTURE_ACTIVE_PROFILE_STATE),
    subscribeProfileSessionStale: () => () => undefined,
    bootstrap: () => Promise.resolve(APP_BOOTSTRAP),
    readPreflight: async () => ({ state: "unavailable", code: "PREFLIGHT_EVIDENCE_MISSING", reason: "Not checked yet." }),
    assistantConversation: undefined,
    assistantModelPreference: undefined,
    applicationLifecycle: () => Promise.resolve(APP_LIFECYCLE),
    quitCheck: () => Promise.resolve(APP_LIFECYCLE),
    chatGptAccount: async () => chatGptStatusFixture(await (Promise.resolve({ state: "signed-out" }))),
    subscribeDay: (input: Parameters<DashboardClient["subscribeDay"]>[0]) => {
      input.onDay(APP_DAY);
      input.onState({ state: "live" });
      return { select() {}, close: () => undefined };
    },
    calendar: (input: Parameters<DashboardClient["calendar"]>[0]) => Promise.resolve(CALENDAR(input)),

    editableSettings: () => Promise.resolve(FIXTURE_EDITABLE_SETTINGS),

    executeCommand: () => new Promise<never>(() => undefined),
  } as unknown as DashboardClient;
  return new Proxy(served, {
    get(target, property, receiver) {
      if (!(property in target)) {
        throw new Error(`the focus fixture does not serve DashboardClient.${String(property)}`);
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

export function appClientWithHistory(): DashboardClient {
  const client = appClient();
  const history = assistantHistoryServer();
  onTestFinished(() => history.close());
  return {
    ...client,
    ...history.client,
    assistantModelPreference: async () => AssistantModelPreferenceViewSchema.parse({
      profileId: history.profileId, epoch: 1, revision: 0, preference: { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT },
    }),
    chatGptAccount: async () => ({ ...await client.chatGptAccount(), assistantAccess: { mode: "api-key", apiKeyAvailable: true } }),
  };
}

export function createDashboardAppMount() {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  Reflect.set(globalThis, "ResizeObserver", class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  });
  let mounted: { root: Root; host: HTMLElement } | undefined;

  async function mount(children: ReactNode): Promise<void> {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    mounted = { root, host };
    await act(async () => root.render(children));
  }

  async function mountSurface(client: DashboardClient, children: ReactNode): Promise<void> {
    await mount(createElement(DashboardClientProvider, { client, children }));
  }

  async function dispose(): Promise<void> {
    const current = mounted;
    mounted = undefined;
    if (current !== undefined) {
      await act(async () => current.root.unmount());
      current.host.remove();
    }
    window.history.replaceState(null, "", "/");
  }

  return { dispose, mount, mountSurface };
}
