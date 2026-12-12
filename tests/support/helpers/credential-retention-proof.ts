import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import type { on } from "node:events";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { sep } from "node:path";
import { z } from "zod";

const failureNameSchema = z.enum(["Error", "AssertionError", "TypeError", "RangeError", "SyntaxError"]);
const failureCauseNameSchema = z.enum([...failureNameSchema.options,
  "TimeoutError", "NativeBrowserClosureUnprovedError", "BrowserLaunchUncertainError", "ProfileCustodyUnavailableError", "BrowserRootUnavailableError"]);
const failureCodeSchema = z.enum(["EACCES", "EPERM", "ENOENT", "ETIMEDOUT", "EBUSY"]);
const locationPattern = /(?:^|\/)((?:tests|src)\/[A-Za-z0-9_./-]+\.(?:[cm]?js|tsx?):[1-9]\d*:[1-9]\d*)\)?$/u;
const locationSchema = z.string().max(240).refine(location => locationPattern.exec(location)?.[1] === location);
const nativeTimingSchema = z.strictObject({
  attempt: z.number().int().min(1).max(2), elapsedMs: z.number().int().safe().nonnegative(),
  spawnObserved: z.boolean(), exitObserved: z.boolean(),
});
const failureCauseSchema = z.union([
  z.enum([...failureCauseNameSchema.options, ...failureCodeSchema.options, "profile-registry-observation-changed", "native-launch-timeout",
    "native-spawn-observed", "native-spawn-unreported", "native-exit-observed", "native-exit-unreported"]),
  z.string().regex(/^native-probe-[12]-launch-[0-9]{1,16}ms$/u).endsWith("ms"),
]);

export function retentionFailureFrameSchema(scenario: string) {
  return z.strictObject({ scenario: z.literal(scenario), assertionsComplete: z.literal(false), failure: z.strictObject({
    name: failureNameSchema, locations: z.array(locationSchema).max(8), causes: z.array(failureCauseSchema).max(20),
  }) });
}

function collectCause(failure: Error, causes: Set<string>) {
  if (failureCauseNameSchema.safeParse(failure.name).success) causes.add(failure.name);
  if (failure.message === "runtime-control: profile-registry-observation-changed") causes.add("profile-registry-observation-changed");
  if (/Timeout [0-9]+ms exceeded/u.test(failure.message)) causes.add("native-launch-timeout");
  const code = failureCodeSchema.safeParse("code" in failure ? failure.code : undefined);
  if (code.success) causes.add(code.data);
  const timing = nativeTimingSchema.safeParse(Reflect.get(failure, "relayNativeProbeTiming"));
  if (timing.success) {
    causes.add(`native-probe-${timing.data.attempt}-launch-${timing.data.elapsedMs}ms`);
    causes.add(timing.data.spawnObserved ? "native-spawn-observed" : "native-spawn-unreported");
    causes.add(timing.data.exitObserved ? "native-exit-observed" : "native-exit-unreported");
  }
}

function failureCauses(error: unknown) {
  const pending = [error], seen = new Set<unknown>(), causes = new Set<string>();
  while (pending.length > 0) {
    const failure = pending.pop();
    if (!(failure instanceof Error) || seen.has(failure)) continue;
    seen.add(failure);
    collectCause(failure, causes);
    pending.push(failure.cause);
    if (failure instanceof AggregateError) { const nested: readonly unknown[] = failure.errors; pending.push(...nested); }
  }
  return [...causes].slice(0, 20);
}

export function createRetentionFailureFrame(scenario: string, error: unknown) {
  const original = error instanceof Error ? error : undefined;
  const related = original?.cause instanceof Error ? original.cause
    : original !== undefined && "actual" in original && original.actual instanceof Error ? original.actual : undefined;
  const name = failureNameSchema.safeParse(original?.name);
  const locations = [original, related].flatMap(failure => failure === undefined ? [] :
    (failure.stack ?? "").split("\n").slice(failure.message.split("\n").length)).flatMap(line => {
    if (!line.trimStart().startsWith("at ")) return [];
    const match = locationPattern.exec(line.replaceAll("\\", "/").trim());
    return match?.[1] === undefined || match[1].length > 240 ? [] : [match[1]];
  }).slice(0, 8);
  return retentionFailureFrameSchema(scenario).parse({ scenario, assertionsComplete: false,
    failure: { name: name.success ? name.data : "Error", locations, causes: failureCauses(error) },
  });
}

type Messages = ReturnType<typeof on>;

export async function retentionProof({ events, closed, scenario, setupNonce, setupWorkspace, ownedSnapshots, ownedWorkspaces }: {
  events: Messages; closed: Promise<void>; scenario: string; setupNonce: string | undefined;
  setupWorkspace: string | undefined; ownedSnapshots: Set<string>; ownedWorkspaces: Set<string>;
}) {
  const stoppedUpgrade = scenario.startsWith("stopped-upgrade-");
  let messages = 0;
  for (;;) {
    const next = await Promise.race([events.next(), closed.then(() => { throw new Error("retention-child-closed-before-proof"); })]);
    assert.equal(next.done, false); assert.ok(++messages <= 3);
    const message = z.union([z.strictObject({ ownedWorkspace: z.string().min(1).max(4096) }), z.strictObject({ ownedSnapshot: z.string().min(1).max(4096) }),
      z.strictObject({ scenario: z.literal(scenario), assertionsComplete: z.literal(true), ...(setupNonce === undefined ? {} : { nonce: z.literal(setupNonce) }) }),
      retentionFailureFrameSchema(scenario)]).parse(next.value?.[0]);
    if ("ownedWorkspace" in message) {
      assert.equal(setupWorkspace, undefined);
      assert.equal(realpathSync(message.ownedWorkspace), message.ownedWorkspace);
      assert.equal(message.ownedWorkspace.startsWith(`${realpathSync(tmpdir())}${sep}incomplete-publication-`), true);
      ownedWorkspaces.add(message.ownedWorkspace);
    } else if ("ownedSnapshot" in message) {
      assert.equal(stoppedUpgrade || scenario.startsWith("startup-upgrade-") || setupWorkspace === undefined, true);
      assert.equal(realpathSync(message.ownedSnapshot), message.ownedSnapshot);
      assert.equal(message.ownedSnapshot.startsWith(`${realpathSync(tmpdir())}${sep}relay-readonly-authority-`), true);
      ownedSnapshots.add(message.ownedSnapshot);
    } else {
      if (!message.assertionsComplete) {
        const error = new Error(`credential-source-retention-failed: ${scenario}; ${message.failure.name}; ${message.failure.causes.join(", ")}; ${message.failure.locations.join(", ")}`);
        error.name = "CredentialSourceRetentionAssertionError";
        throw error;
      }
      break;
    }
  }
}

export async function logoutProof({ events, closed, scenario, crash, child, ownedSnapshots }: {
  events: Messages; closed: Promise<unknown[]>; scenario: string; crash: boolean; child: ChildProcess; ownedSnapshots: Set<string>;
}) {
  let result = await Promise.race([closed.then(value => ({ closed: value })), events.next().then(value => ({ message: value }))]);
  if ("message" in result && result.message.value?.[0] !== undefined && typeof result.message.value[0] === "object" && result.message.value[0] !== null
    && "ownedSnapshot" in result.message.value[0]) {
    const message = z.strictObject({ ownedSnapshot: z.string().min(1).max(4096) }).parse(result.message.value[0]);
    assert.equal(realpathSync(message.ownedSnapshot), message.ownedSnapshot);
    assert.equal(message.ownedSnapshot.startsWith(`${realpathSync(tmpdir())}${sep}relay-readonly-authority-`), true);
    ownedSnapshots.add(message.ownedSnapshot);
    result = await Promise.race([closed.then(value => ({ closed: value })), events.next().then(value => ({ message: value }))]);
  }
  if ("message" in result) {
    const message = z.union([z.strictObject({ scenario: z.literal(scenario), assertionsComplete: z.literal(true) }),
      retentionFailureFrameSchema(scenario)]).parse(result.message.value?.[0]);
    if (!message.assertionsComplete) throw new Error(`logout-child-failed: ${scenario}; ${message.failure.name}; ${message.failure.locations.join(", ")}`);
    assert.equal(crash, false, "crash scenario must reach its durable parent-nonce marker");
    assert.equal(child.exitCode, null); assert.equal(child.signalCode, null);
  } else {
    assert.equal(crash, true, "assertion scenario closed before its proof");
    assert.deepEqual(result.closed, [null, "SIGKILL"]);
  }
}

export function logoutSeed(boundary: string, predecessor: boolean) {
  return predecessor ? boundary === "collision" ? "logout-seed-predecessor-collision" : boundary === "unknown" ? "logout-seed-predecessor-unknown" : "logout-seed-predecessor"
        : boundary === "unknown" ? "logout-seed-unknown" : "logout-seed";
}

export function windowsRefusal(predecessor: boolean, boundary: string) {
  return predecessor && process.platform === "win32" && boundary !== "unknown" && boundary !== "key-replacement" && boundary !== "collision";
}

export function logoutPlan(boundary: string) {
  const poison = ["collision", "writer-close", "unknown-copy", "live-process", "browser-root", "key-replacement", "snapshot-disposal", "process-observation", "browser-busy", "browser-unproved", "process-root-copy", "exited-process"].includes(boundary);
  return { seed: !poison || boundary === "key-replacement" || boundary === "collision", crash: !poison && boundary !== "unknown" };
}
