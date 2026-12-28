import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createInteractiveSessions, interactiveSessionFactory } from "../../../scripts/seeds/interactive-sessions.js";
import { sampleScreenshot } from "../../../scripts/seeds/interactive-screenshot.js";
import type { UcpathStoreDriver } from "../../../src/models/ui/ucpath-driver.js";
import { EidSchema, FingerprintSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import type { WorkerBrowserSessionFactory } from "../../../src/workflow-kit/session.js";
import { ManualScheduler } from "../../support/helpers/executor-sessions.js";

type OpenInput = Parameters<WorkerBrowserSessionFactory["open"]>[0];
const clock = manualClock(new Date("2026-11-24T20:00:00.000Z"));
let workspace = "";
beforeEach(() => { workspace = realpathSync(mkdtempSync(join(tmpdir(), "relay-interactive-contract-"))); });
afterEach(() => { rmSync(workspace, { recursive: true, force: true }); });

function openInput(overrides: Partial<OpenInput> = {}): OpenInput {
  return {
    workerId: WorkerIdSchema.parse("person-lookup-worker-1"), workflowId: WorkflowIdSchema.parse("person-lookup"), system: "ucpath",
    configFingerprint: FingerprintSchema.parse("a".repeat(64)), acceptDownloads: false, exclusive: false, signal: new AbortController().signal,
    duoCeremony: { withCeremony: () => Promise.reject(new Error("The preview must not start Duo")) }, ...overrides,
  };
}

function held(autoFireAtOrBelowMs: number) {
  const host = new AbortController();
  const pace = new ManualScheduler(clock, autoFireAtOrBelowMs);
  return { host, pace, factory: interactiveSessionFactory({ clock, signal: host.signal, workflowId: "person-lookup", workspace }, pace) };
}

async function ucpath(autoFireAtOrBelowMs = 5_000) {
  const preview = held(autoFireAtOrBelowMs);
  const resource = await preview.factory.open(openInput());
  return { ...preview, resource, driver: resource.driver as UcpathStoreDriver };
}

it("refuses a workflow the preview does not cover", () => {
  expect(() => createInteractiveSessions({ clock, signal: new AbortController().signal, workflowId: "separations", workspace }))
    .toThrow("The seeded sessions support Person Lookup only.");
});

it.each<[string, () => string]>([
  ["relative path", () => "preview"],
  ["symbolic link", () => {
    const link = join(workspace, "link");
    mkdirSync(join(workspace, "real"));
    symlinkSync(join(workspace, "real"), link);
    return link;
  }],
])("refuses a workspace that is a %s", (_title, path) => {
  expect(() => createInteractiveSessions({ clock, signal: new AbortController().signal, workflowId: "person-lookup", workspace: path() }))
    .toThrow("The seeded sessions need a canonical workspace folder.");
});

it.each<[string, Partial<OpenInput>]>([
  ["another system", { system: "kuali" }],
  ["another workflow", { workflowId: WorkflowIdSchema.parse("separations") }],
  ["downloads", { acceptDownloads: true }],
  ["an exclusive session", { exclusive: true }],
])("refuses to open %s", async (_title, overrides) => {
  const { factory, pace } = held(5_000);
  await expect(factory.open(openInput(overrides))).rejects.toThrow("The seeded sessions do not support");
  expect(pace.pending()).toEqual([]);
});

it("refuses to probe another system", async () => {
  const { factory } = held(5_000);
  const { workerId, signal } = openInput();
  await expect(factory.probeProfile({ workerId, system: "onbase", signal })).rejects.toThrow("The seeded sessions do not support onbase");
});

it("refuses UCPath operations outside Person Lookup", async () => {
  const { driver } = await ucpath();
  expect(() => driver.readJobSummary({ emplId: EidSchema.parse("10000001") }))
    .toThrow("The seeded ucpath session does not support readJobSummary.");
});

it.each(["host", "acquisition"])("stops opening when the %s signal aborts", async source => {
  const { factory, host, pace } = held(0);
  const acquisition = new AbortController();
  const opening = factory.open(openInput({ signal: acquisition.signal }));
  expect(pace.pending()).toHaveLength(1);
  (source === "host" ? host : acquisition).abort(new Error(`${source} stopped`));
  await expect(opening).rejects.toThrow(`${source} stopped`);
  expect(pace.pending()).toEqual([]);
});

it("stops a held search when its session closes and proves the closure", async () => {
  const { driver, pace, resource } = await ucpath();
  const search = driver.searchPersonOrg({ kind: "by-name", name: "Dana, Synthetic", keepNonHdh: false });
  const stopped = expect(search).rejects.toThrow("The seeded ucpath session closed.");
  expect(pace.pending()).toHaveLength(1);
  await expect(resource.close({ reason: "poisoned" })).resolves.toEqual({
    sessionId: resource.sessionId, system: "ucpath", pagesClosed: true, contextClosed: true,
  });
  await stopped;
  expect(pace.pending()).toEqual([]);
  await expect(resource.reset({ signal: new AbortController().signal })).rejects.toThrow("The seeded ucpath session closed.");
  await expect(resource.screenshot?.()).resolves.toMatchObject({ state: "unavailable", reason: "page-closed" });
});

it("closes without waiting once the host has stopped", async () => {
  const { host, pace, resource } = await ucpath();
  host.abort(new Error("host stopped"));
  await expect(resource.close({ reason: "worker-stop" })).resolves.toMatchObject({ pagesClosed: true, contextClosed: true });
  expect(pace.pending()).toEqual([]);
});

it("answers a typed name with the sample guest and stores nothing about the input", async () => {
  const { driver } = await ucpath();
  const found = await driver.searchPersonOrg({ kind: "by-name", name: "Lee, Jordan", keepNonHdh: false });
  expect(found.selection.selected).toMatchObject({ name: "Synthetic Guest", emplId: "10000042" });
  const match = await driver.searchPersonMatch({ lastName: "Lee", firstName: "Jordan" });
  expect(match).toEqual({ hits: [{ emplId: "10000042", name: "Synthetic Guest" }], confirmed: [{ emplId: "10000042", name: "Synthetic Guest" }], dropped: [] });
  expect(readdirSync(workspace)).toEqual([]);
});

it("keeps the failed first search for the next worker inside the workspace", async () => {
  const first = await ucpath();
  const input = { kind: "by-name", name: "Synthetic Ivy", keepNonHdh: false } as const;
  await expect(first.driver.searchPersonOrg(input)).rejects.toThrow("The seeded UCPath search timed out.");
  const second = await ucpath();
  await expect(second.driver.searchPersonOrg(input)).resolves.toMatchObject({ selection: { status: "resolved" } });
  expect(readdirSync(workspace)).toEqual(["interactive-sessions"]);
});

it("refuses scratch that leads outside the workspace", async () => {
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "relay-interactive-outside-")));
  try {
    symlinkSync(outside, join(workspace, "interactive-sessions"));
    const { driver } = await ucpath();
    await expect(driver.searchPersonOrg({ kind: "by-name", name: "Synthetic Ivy", keepNonHdh: false }))
      .rejects.toThrow("The seeded session folder must stay inside its workspace.");
    expect(readdirSync(outside)).toEqual([]);
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

it("draws a complete sample page", () => {
  const { bytes, width, height } = sampleScreenshot();
  const png = Buffer.from(bytes);
  expect([png.toString("latin1", 1, 4), png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual(["PNG", width, height]);
  const pixels = png.indexOf("IDAT", 0, "latin1");
  expect(inflateSync(png.subarray(pixels + 4, pixels + 4 + png.readUInt32BE(pixels - 4)))).toHaveLength((width + 1) * height);
});
