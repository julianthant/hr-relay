import { Session } from "node:inspector/promises";
import { frameLabel, parseCpuProfile, topInclusive } from "../../../../scripts/bench/dashboard-checkpoint-report.js";
import { systemClock } from "../../../../src/rules/time/clock.js";

type Window = { fromUs: number; toUs: number };
type Profile = ReturnType<typeof parseCpuProfile>;

function report(profile: Profile, window: Window) {
  const checkout = process.cwd();
  const self = new Map<string, number>();
  for (const { stack, atUs, delta } of profile.samples) {
    if (atUs < window.fromUs || atUs > window.toUs) continue;
    const name = frameLabel(stack.callFrame, checkout);
    if (name !== undefined) self.set(name, (self.get(name) ?? 0) + delta);
  }
  const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const totals = topInclusive(profile, { checkout, window, own: url => url.includes("/src/"), limit: 18 });
  process.stderr.write(`[cpu3243] from=${Math.round((window.fromUs - profile.startUs) / 1000)}ms gap=${Math.round((window.toUs - window.fromUs) / 1000)}ms\n`);
  for (const [name, us] of top) process.stderr.write(`[cpu3243] self ${Math.round(us / 1000)}ms ${name}\n`);
  for (const { name, ms } of totals) process.stderr.write(`[cpu3243] total ${ms}ms ${name}\n`);
}

export async function profileGaps(work: () => Promise<void>) {
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.start");
    const start = systemClock.monotonicMs();
    const windows: Window[] = [];
    let fromUs = 0;
    const tick = () => {
      const toUs = (systemClock.monotonicMs() - start) * 1000;
      if (toUs - fromUs > 500_000) windows.push({ fromUs, toUs });
      fromUs = toUs;
    };
    const timer = setInterval(tick, 50);
    try { await work(); }
    finally {
      clearInterval(timer);
      tick();
      const profile = parseCpuProfile((await session.post("Profiler.stop")).profile);
      const inbox = topInclusive(profile, { checkout: process.cwd(), own: url => url.includes("/runs/notifications/inbox.ts") });
      process.stderr.write(`[cpu3243] whole profile inbox ${JSON.stringify(inbox)}\n`);
      for (const window of windows) report(profile, { fromUs: profile.startUs + window.fromUs, toUs: profile.startUs + window.toUs });
    }
  } finally { session.disconnect(); }
}
