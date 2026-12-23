import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach } from "vitest";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";

export const NOW = "2026-08-03T18:00:00.000Z";
export const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
export const absent = (reason: string) => ({ state: "absent", reason });
const ENDED = new Set(["done", "failed", "interrupted", "cancelled", "partial"]);

export function run(index: number, title: string, status: string, extra: Record<string, unknown> = {}): QueueSurfaceWire {
  return QueueSurfaceWireSchema.parse({
    runId: uuid(index), itemId: uuid(index), workflowId: "sections-fixture", traceId: `wf-100001-${String(index).padStart(4, "0")}`, attempt: 1, parent: null,
    actorId: "fixture", appVersion: { state: "present", value: "0.1.0" }, descriptorVersion: 1, descriptorHash: "a".repeat(64), configFingerprint: "b".repeat(64),
    resolvedInstances: [], dryRun: false, priority: "interactive", runNumber: { state: "present", value: index + 1 }, session: absent("No session"), linkedRuns: [], facts: absent("No result"),
    startedAt: new Date(Date.parse(NOW) - index * 60_000).toISOString(), updatedAt: NOW, endedAt: ENDED.has(status) ? { state: "present", value: NOW } : absent("Not ended"),
    operatorWait: { state: "absent" }, gateOpenedAt: absent("No gate"), displayName: absent("Not renamed"), title, subtitle: absent("No subtitle"), status,
    liveMessage: absent("No message"), warnings: absent("No warnings"), pipeline: [], panelKind: "run", availableSections: ["logs"], actions: [], rowRevision: 1, surfaceKind: "single", ...extra,
  });
}

export function parentRun(index: number, title: string, status: string, label = "Sections fixture") {
  return { runId: uuid(index), visibility: "linked", workflowId: "sections-fixture", label, partitionDay: "2026-08-03", panelKind: "group", status, title };
}

export function group(index: number, title: string, status: string, people: readonly (readonly [string, string])[]): readonly QueueSurfaceWire[] {
  const parent = { ...parentRun(index, title, status), visibility: "inline" };
  const members = people.map(([name, state], offset) => run(index + offset + 1, name, state, { parent }));
  const count = (state: string) => people.filter(person => person[1] === state).length;
  return [run(index, title, status, {
    surfaceKind: "operation", memberRunIds: members.map(member => member.runId),
    memberRollup: { total: people.length, terminal: people.filter(person => ENDED.has(person[1])).length, failed: count("failed") },
    memberPreview: absent("No preview"),
  }), ...members];
}

type Listing = ComponentProps<typeof QueuePanel>["listing"];
type Shown = Readonly<{ selectedRunId?: string; wells?: readonly string[]; listing?: Listing }>;

export function drawnSections(host: ParentNode): readonly string[] {
  return [...host.querySelectorAll("[data-queue-band], [data-queue-title-head]")]
    .map(node => node instanceof HTMLHeadingElement ? `# ${node.dataset.queueBand}` : node.parentElement?.textContent ?? "");
}

export function movePointer(host: ParentNode, type: "pointerover" | "pointerout"): Promise<void> {
  return act(async () => {
    host.querySelector("[data-queue-scroll]")?.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: document.body }));
  });
}

export function queueSectionsHost() {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  let root: Root | undefined;
  beforeEach(() => {
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root?.unmount());
    host.remove();
  });
  const show = (element: ReactNode) => act(async () => root?.render(element));
  const render = (surfaces: readonly QueueSurfaceWire[], { selectedRunId, wells = [], listing }: Shown = {}) => show(createElement(QueuePanel, {
    surfaces, panel: { panelLabel: "Sections fixture" }, state: { selectedRunId, nowIso: NOW, openWells: new Set<string>(wells), panelWorkflowId: "sections-fixture" },
    handlers: { onSelect: () => undefined, onToggleWell: () => undefined }, actionsOf: surface => surface.actions, workflowLabelOf: () => "Sections fixture", listing,
  }));
  return {
    host, show, render,
    sections: () => drawnSections(host),
    people: () => [...host.querySelectorAll("tbody tr")].map(row => row.textContent),
    pointer: (type: "pointerover" | "pointerout") => movePointer(host, type),
  };
}
