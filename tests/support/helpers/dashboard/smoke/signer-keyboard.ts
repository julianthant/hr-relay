import type { Locator, Page, Request as SentRequest } from "@playwright/test";
import type { DashboardPage } from "./dashboard-page.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../../../src/models/dashboard/start-plan.js";
import { CommandResultSchema } from "../../../../../src/rules/commands/commands.js";
import { singleAppliedRunId } from "../../../fixtures/operator-command-fixtures.js";
import { DashboardStreamEnvelopeSchema, type StreamRow } from "../../../../../src/models/dashboard/subscription.js";
import { expect } from "./scripted-run-fixtures.js";

export async function tabTo(page: Page, control: Locator) {
  await expect(control).toBeVisible();
  await expect(control).toBeEnabled();
  for (let presses = 0; presses < 40 && !await control.evaluate(node => node === document.activeElement); presses += 1) {
    await page.keyboard.press("Tab");
  }
  await expect(control).toBeFocused();
}

export async function arrowTo(page: Page, control: Locator) {
  await expect(control).toBeVisible();
  for (let presses = 0; presses < 40 && !await control.evaluate(node => node === document.activeElement); presses += 1) {
    await page.keyboard.press("ArrowDown");
  }
  await expect(control).toBeFocused();
}

export const WITHHELD_SIGNER = "Synthetic Withheld Signer";
export const WITHHELD_PROFILE = "SYNTHETIC-I9-PROFILE";

type FailureVariant = "unverified" | "older" | "stale";

export async function shapeSignerStream(page: Page, runId: string, revision: number, variant: FailureVariant) {
  await page.exposeFunction("relaySignerFrame", (data: string) => {
    const envelope = DashboardStreamEnvelopeSchema.parse(JSON.parse(data));
    if (envelope.type !== "snapshot" && envelope.type !== "change") return data;
    const rows = envelope.rows.flatMap<StreamRow>(row => {
      if (row.model !== "run-panel" || row.key !== runId || row.value.state !== "available") return [row];
      if (variant === "stale") return row.value.detail.rowRevision > revision ? [] : [row];
      const sections = row.value.sections.map(section => {
        if (section.section !== "failure" || section.payload.state !== "available") return section;
        const { display, ...failure } = section.payload.value;
        if (display === undefined) throw new Error("Expected the served signer failure display");
        const summary = `Unverified signer observation: ${WITHHELD_SIGNER}, ${WITHHELD_PROFILE}`;
        const value = variant === "older" ? { ...failure, summary } : {
          ...failure, summary, display: { ...display, observation: `${summary}. The delegated I-9 lookup reason could not be verified.` },
        };
        return { ...section, payload: { ...section.payload, value } };
      });
      return [{ ...row, value: { ...row.value, sections } }];
    });
    return JSON.stringify(DashboardStreamEnvelopeSchema.parse({ ...envelope, rows }));
  });
  await page.evaluate(installSignerStream, runId);
}

declare global {
  interface Window { relaySignerFrame(data: string): Promise<string> }
}

function installSignerStream(runId: string) {
  const fetchFromServer = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const response = await fetchFromServer(input, init);
    if (url.origin !== location.origin || url.pathname !== "/events/v1"
      || !url.searchParams.get("topics")?.split(",").includes(`run:${runId}`)) return response;
    if (!response.ok || response.body === null || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      throw new Error("Expected the served run event stream");
    }
    let pending = "";
    const body = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string, string>({
      async transform(chunk, controller) {
        pending += chunk;
        let boundary = pending.indexOf("\n\n");
        while (boundary !== -1) {
          const frame = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          const lines = frame.split("\n");
          const index = lines.findIndex(line => line.startsWith("data: "));
          const line = lines[index];
          if (line !== undefined) lines[index] = `data: ${await window.relaySignerFrame(line.slice(6))}`;
          controller.enqueue(`${lines.join("\n")}\n\n`);
          boundary = pending.indexOf("\n\n");
        }
      },
    })).pipeThrough(new TextEncoderStream());
    return new Response(body, { headers: response.headers, status: response.status });
  };
}

async function advanceRetry(page: Page, dialog: Locator) {
  const next = dialog.getByRole("button", { name: "Next", exact: true });
  await expect(next).toBeEnabled();
  await tabTo(page, next);
  await page.keyboard.press("Enter");
}

async function dismissPlanningRetry(page: Page, dialog: Locator, retry: Locator) {
  const endpoint = new URL("/api/v1/start-plans", page.url()).href;
  const release = Promise.withResolvers<void>();
  await page.route(endpoint, async route => {
    const response = await route.fetch({ maxRedirects: 0 });
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await tabTo(page, retry);
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(dialog).toBeFocused();
    await advanceRetry(page, dialog);
    const start = dialog.getByRole("button", { name: "Start live run", exact: true });
    await expect(start).toBeEnabled();
    await tabTo(page, start);
    const [pending] = await Promise.all([
      page.waitForRequest(request => request.url() === endpoint && request.method() === "POST"),
      page.keyboard.press("Enter"),
    ]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(retry).toBeFocused();
    const lateReply = page.waitForResponse(response => response.request() === pending);
    release.resolve();
    const response = await lateReply;
    expect(response.ok()).toBe(true);
    StartPlanWireSchema.parse(await response.json());
    await expect(dialog).toBeHidden();
    await expect(retry).toBeFocused();
  } finally {
    release.resolve();
  }
}

export function watchLaunches(page: Page) {
  const launches: { commands: SentRequest[]; plans: SentRequest[] } = { commands: [], plans: [] };
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/v1/commands") launches.commands.push(request);
    if (path === "/api/v1/start-plans") launches.plans.push(request);
  });
  return launches;
}

export async function retryFromLogs({ dashboard, page, retry, source }: {
  dashboard: DashboardPage; page: Page; retry: Locator; source: { runId: string; expectedVersion: number };
}) {
  const { commands, plans } = watchLaunches(page);
  const dialog = page.getByRole("dialog", { name: "Rerun", exact: true });
  await dismissPlanningRetry(page, dialog, retry);
  expect(commands).toEqual([]);
  expect(plans).toHaveLength(1);
  await page.keyboard.press("Space");
  await expect(dialog).toBeFocused();
  await advanceRetry(page, dialog);
  const start = dialog.getByRole("button", { name: "Start live run", exact: true });
  await expect(start).toBeEnabled();
  expect(plans).toHaveLength(1);
  await dashboard.expectNoSidewaysScroll();
  expect(commands).toEqual([]);
  await tabTo(page, start);
  const reply = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/commands"
    && response.request().method() === "POST");
  await page.keyboard.press("Enter");
  const replacement = singleAppliedRunId(CommandResultSchema.parse(await (await reply).json()));
  await expect(dialog).toBeHidden();
  expect(commands.map((sent): unknown => sent.postDataJSON())).toEqual([expect.objectContaining({ family: "start", type: "start-run" })]);
  expect(plans).toHaveLength(2);
  for (const plan of plans) expect(StartPlanRequestSchema.parse(plan.postDataJSON()).rerunSource).toMatchObject(source);
  return replacement;
}
