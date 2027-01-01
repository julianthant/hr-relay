import { createHash } from "node:crypto";
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { assertHeadlessCopySettings } from "./idle-three-tab.js";
import { RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { RunLogSearchResponseSchema } from "../../src/models/dashboard/run-detail.js";
import { withBenchBrowser, withBenchmarkCheckout, type BenchBrowserSession } from "./clone-browser.js";
import { withBenchClone } from "./profile-clone.js";
import { summarizeLogWindow, type LogWindowTrial } from "./logs-window-samples.js";

const FullSha = z.string().regex(/^[0-9a-f]{40}$/u);
const Fixture = z.strictObject({ runId: z.uuid(), day: z.iso.date(), workflow: z.string().min(1), query: z.string().trim().min(3).max(256) });

async function measure({ context, page, origin }: BenchBrowserSession, fixture: z.output<typeof Fixture>, expectIndex: boolean) {
  const { runId, day, workflow, query } = fixture;
  if (context.pages().length !== 1) throw new Error("log-window-bench-window-count");
  page.setDefaultTimeout(10_000);
  const queryString = new URLSearchParams({ day, view: JSON.stringify({ workflow }) });
  await page.goto(`${origin}/?${queryString.toString()}`);
  const row = page.locator(`[data-demo-row-id="${runId}"] [data-queue-open]`);
  await row.waitFor();
  const visible = page.getByRole("region", { name: "Run logs", exact: true });
  const paint = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const openedAt = performance.now();
  await row.press("Enter");
  const viewLogs = page.getByRole("button", { name: "View logs", exact: true });
  await visible.or(viewLogs).first().waitFor();
  if (await visible.isHidden()) await viewLogs.click();
  await visible.waitFor();
  await page.getByRole("button", { name: "Search logs" }).waitFor();
  await paint();
  const openMs = performance.now() - openedAt;

  await page.getByRole("button", { name: "Search logs" }).click();
  const response = expectIndex ? page.waitForResponse(value => new URL(value.url()).pathname === `/api/v1/runs/${runId}/log-search`) : undefined;
  const count = page.getByRole("search").getByText(/^1 of [1-9]\d*$/u);
  const searchAt = performance.now();
  const painted = page.getByRole("searchbox", { name: "Search logs" }).fill(query).then(async () => {
    await count.waitFor();
    await paint();
    const searchMs = performance.now() - searchAt;
    return { searchMs, matches: Number((await count.innerText()).split(" ").at(-1)) };
  });
  const [search, reply] = await Promise.all([painted, response]);
  if (reply !== undefined) {
    if (!reply.ok()) throw new Error(`log-window-bench-search-http-${String(reply.status())}`);
    const hits = RunLogSearchResponseSchema.parse(await reply.json());
    if (hits.runId !== runId || hits.matchedNoteIds.length === 0) throw new Error("log-window-bench-search-hit-missing");
  }
  return { openMs, ...search };
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  fixture: { type: "string" }, output: { type: "string" }, runs: { type: "string", default: "20" },
} });
const [base, target] = z.tuple([FullSha, FullSha]).parse(positionals);
const fixture = Fixture.parse(JSON.parse(readFileSync(z.string().parse(values.fixture), "utf8")));
const output = z.string().parse(values.output);
const repetitions = z.coerce.number().int().min(5).max(20).parse(values.runs);
process.env[RUNTIME_PROFILE_ENV] = "development";
const [{ benchReader }, { readAppSettings }] = await Promise.all([
  import("./bench-store.js"), import("../../src/backend/storage/sqlite/settings-storage.js"),
]);
const stop = new AbortController();
const interrupt = () => stop.abort(new Error("log-window-bench-interrupted"));
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
let historyDigest: string | undefined;

async function sample(sha: string, expectIndex: boolean) {
  stop.signal.throwIfAborted();
  const trials: LogWindowTrial[] = [];
  let phase: Extract<LogWindowTrial, { state: "error" }>["phase"] = "setup";
  try {
    await withBenchmarkCheckout(sha, checkout => withBenchClone("development", async (workspace, retainClone, { stateRoot, activeProfileId }) => {
      const state = benchReader(join(stateRoot, "state.db"), 250);
      try {
        const settings = readAppSettings(state);
        assertHeadlessCopySettings(settings?.saved?.settings ?? settings?.initialization.settings.settings);
      } finally { state.close(); }
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(join(stateRoot, "files", "imported-history.sqlite"))) {
        if (!Buffer.isBuffer(bytes)) throw new Error("log-window-bench-history-read-invalid");
        hash.update(bytes);
      }
      const observed = hash.digest("hex");
      historyDigest ??= observed;
      if (observed !== historyDigest) throw new Error("log-window-bench-history-changed");
      await withBenchBrowser({ workspace, checkout, profileId: activeProfileId, signal: stop.signal, retainClone }, async session => {
        for (let index = 0; index < repetitions; index++) {
          session.signal.throwIfAborted();
          phase = "measurement";
          trials.push({ state: "measured", ...await measure(session, fixture, expectIndex), load: loadavg()[0] });
          phase = "teardown";
        }
      });
    }));
  } catch (error) {
    const code = error instanceof Error && /^[a-z0-9-]+$/u.test(error.message) ? error.message : "log-window-bench-browser-or-sample-error";
    trials.push({ state: "error", phase, error: code, load: loadavg()[0] });
  }
  return trials;
}

try {
  const before = await sample(base, false);
  const after = await sample(target, true);
  const baseline = summarizeLogWindow(base, before, repetitions), candidate = summarizeLogWindow(target, after, repetitions);
  const matchCounts = [...new Set([...before, ...after].flatMap(trial => trial.state === "measured" ? [trial.matches] : []))];
  writeFileSync(output, `${JSON.stringify({ baseline, candidate, matchCounts, windows: 1, node: process.version, cores: availableParallelism() }, null, 2)}\n`,
    { mode: 0o600, flag: "wx" });
  if (baseline.failures || candidate.failures || baseline.unrun || candidate.unrun || matchCounts.length !== 1) process.exitCode = 1;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
