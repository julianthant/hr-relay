import { expect, type Locator, type Page, type Request } from "@playwright/test";
import type { SeededServer } from "../served-fixtures/seeded-bff.js";
import { CommandResultSchema, type CommandResult } from "../../../../../src/rules/commands/commands.js";
import { noBannedText, type StateRuleContext } from "./state-rules.js";

export const WORKFLOW_LABELS = ["Person Lookup", "Search Smart HR Transactions", "Separations", "I-9 Check", "Onboarding", "Work-Study", "Emergency Contact"] as const;
const QUIET_MS = 300;
export const DATA_PAGE_LABELS = ["Spreadsheets", "Records", "Explorer", "Analytics"] as const;

export const DESKTOP_VIEWPORTS = [{ width: 1280, height: 720 }, { width: 1024, height: 720 }] as const;

class DashboardToasts {
  readonly toasts: Locator;

  constructor(readonly page: Page) {
    this.toasts = page.locator('[data-slot="toast"]');
  }

  async clearToasts(): Promise<void> {
    for (const close of await this.page.getByRole("button", { name: "Close toast" }).all()) await close.click();
    await expect(this.toasts).toHaveCount(0);
  }

  async expectOneToast(sentence: string, standing?: string): Promise<void> {
    await expect(this.toasts.filter({ has: this.page.getByText(sentence, { exact: true }) })).toHaveCount(1);
    if (standing !== undefined) await expect(this.page.locator(".workspace-notices").getByText(standing, { exact: true })).toHaveCount(1);
    await expect(this.toasts, "no other toast").toHaveCount(1);
    expect(await noBannedText({ page: this.page } as StateRuleContext), "text an operator must never read").toEqual([]);
  }

  async expectNoToast(): Promise<void> {
    await expect(this.toasts).toHaveCount(0);
    expect(await noBannedText({ page: this.page } as StateRuleContext), "text an operator must never read").toEqual([]);
  }

}

export class DashboardPage extends DashboardToasts {
  readonly sidebar: Locator;
  readonly workflows: Locator;
  readonly queue: Locator;
  readonly runPanel: Locator;
  readonly startRunButton: Locator;
  readonly dialog: Locator;

  constructor(page: Page, private readonly server: SeededServer) {
    super(page);
    this.sidebar = page.getByRole("complementary", { name: "Workspace" });
    this.workflows = page.getByRole("navigation", { name: "Workflows" });
    this.queue = page.getByRole("region", { name: "Queue" });
    this.runPanel = page.getByRole("region", { name: "Selected run logs" });
    this.startRunButton = page.locator('[aria-label="Queue header"]').getByRole("button", { name: "Start run", exact: true });
    this.dialog = page.getByRole("dialog", { name: "Start run", exact: true });
    page.on("dialog", dialog => { if (dialog.type() === "beforeunload") void dialog.accept(); });
    page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/api/")) { this.reads.add(request); this.lastReadAt = Date.now(); } });
    page.on("requestfinished", request => { this.reads.delete(request); this.lastReadAt = Date.now(); });
    page.on("requestfailed", request => { this.reads.delete(request); this.lastReadAt = Date.now(); });
  }

  private readonly reads = new Set<Request>();
  private lastReadAt = 0;

  async settleReads(): Promise<void> {
    await expect
      .poll(() => this.reads.size === 0 && Date.now() - this.lastReadAt >= QUIET_MS, { message: "API reads never went quiet" })
      .toBe(true);
  }

  async open(): Promise<void> {
    const url = new URL("/", this.server.baseUrl);
    url.searchParams.set("day", this.server.day);
    await this.page.goto(url.toString());
    await expect(this.sidebar).toBeVisible();
  }

  pageHeading(name: string | RegExp): Locator {
    return this.page.getByRole("heading", { level: 1, name, exact: true });
  }

  async openWorkflow(label: string): Promise<void> {
    const expand = this.page.getByRole("button", { name: "Expand sidebar" });
    if (await expand.isVisible()) await expand.click();
    await this.workflows.getByRole("button", { name: label, exact: true }).click();
    await expect(this.pageHeading(`${label} queue`)).toBeVisible();
  }

  async openDataPage(label: string): Promise<void> {
    const sections = this.page.getByRole("navigation", { name: "Settings sections" });
    if (!(await sections.isVisible())) await this.page.getByRole("button", { name: "Settings", exact: true }).click();
    await sections.getByRole("link", { name: label, exact: true }).click();
    await expect(this.pageHeading(label)).toBeVisible();
  }

  runId(key: string): string {
    const runId = this.server.runIds[key];
    if (runId === undefined) throw new Error(`Missing seeded run: ${key}`);
    return runId;
  }

  async openRun(runId: string): Promise<void> {
    const row = this.queue.locator(`[data-demo-row-id="${runId}"]`);
    await row.getByRole("button").and(row.locator("[data-queue-open]")).press("Enter");
    await this.expectRunOpen(runId);
  }

  async showLogs(): Promise<void> {
    const logs = this.runPanel.getByRole("region", { name: "Run logs" });
    const open = this.runPanel.getByRole("button", { name: "View logs", exact: true });
    await expect(logs.or(open).first()).toBeVisible();
    if (await open.isVisible()) await open.press("Enter");
    await expect(logs).toBeVisible();
  }

  async expectRunOpen(runId: string): Promise<void> {
    await expect(this.page).toHaveURL(url => url.searchParams.get("run") === runId);
    await expect(this.runPanel).toBeVisible();
  }

  async reloadRun(runId: string): Promise<void> {
    await this.settleReads();
    await this.page.reload();
    await this.expectRunOpen(runId);
    await this.settleReads();
  }

  async openStartDialog(): Promise<void> {
    await this.startRunButton.click();
    await expect(this.dialog.getByRole("heading", { name: "Start run" })).toBeVisible();
  }

  async fillStartDialog(eid: string): Promise<void> {
    await this.dialog.locator("textarea").fill(eid);
    await this.dialog.getByRole("button", { name: "Choose effective date" }).click();
    await this.page.getByRole("dialog").last().getByRole("gridcell", { name: /16/ }).first().click();
    await this.dialog.getByRole("button", { name: "Next" }).click();
    await expect(this.dialog.getByRole("region", { name: "Options", exact: true })).toBeVisible();
    await expect(this.dialog.getByText("All checks passed")).toBeVisible();
  }

  async pressAgain(button: Locator): Promise<void> {
    await this.page.keyboard.press("Enter");
    await button.dispatchEvent("click", undefined, { timeout: 500 }).catch(() => undefined);
  }

  async holdCommands(type: string): Promise<{ readonly sent: () => number; readonly release: () => void; readonly result: () => Promise<CommandResult> }> {
    let sent = 0;
    let answer: (result: CommandResult) => void = () => undefined;
    const answered = new Promise<CommandResult>(resolve => { answer = resolve; });
    let release = (): void => undefined;
    const released = new Promise<void>(resolve => { release = resolve; });
    await this.page.route("**/api/v1/commands", async route => {
      if ((route.request().postDataJSON() as { type?: string }).type !== type) return route.continue();
      sent += 1;
      await released;
      const response = await route.fetch();
      answer(CommandResultSchema.parse(await response.json()));
      return route.fulfill({ response });
    });
    return { sent: () => sent, release, result: () => answered };
  }

  async expectNoSidewaysScroll(): Promise<void> {
    await expect.poll(() => this.page.evaluate(() => {
      const root = document.scrollingElement ?? document.documentElement;
      return root.scrollWidth - root.clientWidth;
    }), { message: "horizontal page overflow in CSS pixels" }).toBeLessThanOrEqual(0);
  }
}
