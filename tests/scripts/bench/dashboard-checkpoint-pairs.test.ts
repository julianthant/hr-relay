import { beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ exec: [] as { args: readonly string[]; script: string }[] }));

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: (_command: string, args: readonly string[]) => {
    calls.exec.push({ args, script: args[args.indexOf("--eval") + 1] ?? "" });
    return `\n${JSON.stringify({ entry: "/checkout/dist/dashboard-checkpoint/serve.js", execArgv: [] })}\n`;
  },
}));

beforeEach(() => { calls.exec.length = 0; });

it("hands the comparison's own pid to the serve build child, which outlives the build", async () => {
  const { buildServe } = await import("../../../scripts/bench/dashboard-checkpoint-pairs.js");
  expect(buildServe("/checkout", "bundle")).toEqual({ entry: "/checkout/dist/dashboard-checkpoint/serve.js", execArgv: [] });
  const [call] = calls.exec;
  expect(call?.args.slice(call.args.indexOf("--") + 1)).toEqual(["bundle", String(process.pid)]);
  expect(call?.script).toContain("checkpointServe(process.argv[1], \"private\", Number(process.argv[2]))");
});
