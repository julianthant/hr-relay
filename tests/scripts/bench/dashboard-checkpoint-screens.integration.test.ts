import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { z } from "zod";
import { createLedger } from "../../../scripts/bench/dashboard-checkpoint-captures.js";
import { parseCpuProfile, topInclusive } from "../../../scripts/bench/dashboard-checkpoint-report.js";
import { checkpointProfileFile, profileFirstRead } from "../../../scripts/bench/dashboard-checkpoint-screens.js";

const queuePage = `<body><script>
function renderQueue() { let total = 0; const end = performance.now() + 300; while (performance.now() < end) total += Math.sqrt(total + 1); return total; }
renderQueue();
document.body.dataset.ready = "true";
</script></body>`;

async function serveQueue(): Promise<{ server: Server; origin: string }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(queuePage);
  });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  const { port } = z.object({ port: z.int() }).parse(server.address());
  return { server, origin: `http://127.0.0.1:${String(port)}` };
}

it("closes the Queue first-read profile across the navigation that loads the page", async () => {
  const { server, origin } = await serveQueue();
  const directory = mkdtempSync(join(tmpdir(), "checkpoint-screen-profile-"));
  const context = await chromium.launchPersistentContext(join(directory, "browser"), { headless: true });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    const cdp = await context.newCDPSession(page);
    const captures = createLedger();
    const path = join(directory, checkpointProfileFile("Queue"));
    await profileFirstRead(cdp, path, async () => {
      await page.goto(origin, { waitUntil: "commit" });
      await page.locator("body[data-ready]").waitFor({ state: "attached" });
    }, { captures, signal: AbortSignal.timeout(60_000) });
    expect(captures.entries).toEqual([expect.objectContaining({ id: "queue.cpuprofile", state: "measured" })]);
    const profile: unknown = JSON.parse(readFileSync(path, "utf8"));
    const { startTime, endTime, samples } = z.object({ startTime: z.number(), endTime: z.number(), samples: z.array(z.int()) }).parse(profile);
    expect(endTime).toBeGreaterThan(startTime);
    expect(samples.length).toBeGreaterThan(0);
    const names = topInclusive(parseCpuProfile(profile), { checkout: directory, limit: 20 }).map(entry => entry.name);
    expect(names).toContainEqual(expect.stringMatching(/^renderQueue /u));
  } finally {
    await context.close();
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
