import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterEach, expect, it, vi } from "vitest";
import { copySigninLaunchOptions, handOverCopySignin } from "../../../scripts/profiles/copy-signin.js";

const origin = "http://relay.test", proof = "session-sentinel";
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function reachable(port: number, host: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect(port, host, () => { socket.destroy(); resolve(true); });
    socket.on("error", () => { resolve(false); });
  });
}

it.each(["development", "staging"] as const)("shares the %s dashboard only on loopback without storing a resume proof", async profile => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-copy-attach-")));
  roots.push(root);
  const registry = join(root, "registry");
  vi.stubEnv("PWTEST_SERVER_REGISTRY", registry);
  const context = await chromium.launchPersistentContext(join(root, "browser"), copySigninLaunchOptions(true));
  const stdout = vi.spyOn(process.stdout, "write"), stderr = vi.spyOn(process.stderr, "write");
  try {
    await context.route(`${origin}/**`, route => route.fulfill({ body: "<aside aria-label='Workspace'>Opened</aside>", contentType: "text/html" }));
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(origin);
    await page.evaluate(value => sessionStorage.setItem("session", value), proof);
    const endpoint = await handOverCopySignin(context, page, { profile, origin, summary: `${profile}: opened\n` });
    const written = (spy: typeof stdout) => spy.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(written(stdout)).toBe(`${profile}: opened\nattach: playwright-cli attach relay-${profile}\n`);
    for (const text of [written(stdout), written(stderr)]) {
      expect(text).not.toContain(proof);
      expect(text).not.toContain(endpoint);
    }
    const descriptors = readdirSync(registry).map(name => readFileSync(join(registry, name), "utf8"));
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]).toContain(`"relay-${profile}"`);
    expect(descriptors[0]).toContain(endpoint);
    expect(descriptors[0]).not.toContain(proof);

    const url = new URL(endpoint);
    expect(url.hostname).toBe("127.0.0.1");
    const remote = await chromium.connect(endpoint);
    expect(await remote.contexts()[0]?.pages()[0]?.evaluate(key => [location.origin, localStorage.getItem(key), sessionStorage.getItem("session")], "relay.profile.resume")).toEqual([origin, null, proof]);
    await remote.close();
    const external = Object.values(networkInterfaces()).flat().filter(nic => nic !== undefined)
      .filter(({ family, internal }) => family === "IPv4" && !internal);
    for (const { address } of external) expect(await reachable(Number(url.port), address)).toBe(false);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    await context.close();
  }
}, 60_000);
