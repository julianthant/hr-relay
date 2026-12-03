import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash,randomUUID } from "node:crypto";
import { on,once } from "node:events";
import { existsSync,mkdirSync,readFileSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { BrowserRootsSchema } from "../../../src/backend/storage/browser-root-contract.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH,ProtectedSettingsApplyInputSchema } from "../../../src/models/config/protected-settings.js";
import { LogoutSettlementSchema } from "../../../src/models/profiles/profile.js";
import { testProcessImport } from "../compiled-process.js";
import { scaledMs } from "../time-scale.js";
import { createBoundProfileFixture } from "./admission-fixture.js";
import { credentialKeychainTestEnvironment,FakeKeyringEntry } from "./credential-keychain-fake.js";

export type CredentialSourceRetentionCase = "readonly-native-close" | "worker-native-open" | "writer-close" | "duo-read-first" | "duo-read-second" | "stopped-head-close"
  | "protected-source" | "chatgpt-source" | "account-projection" | "stopped-control-snapshot-disposal" | "setup-protected-close" | "startup-upgrade-key-close" | "startup-upgrade-service-inspection"
  | "stopped-upgrade-service" | "stopped-upgrade-command"
  | "startup-upgrade-binding-inspection" | "startup-upgrade-unproved-close" | "startup-upgrade-closed-publication-refusal"
  | "browser-root-native-success" | "browser-root-busy" | "browser-root-close-unproved" | "browser-root-stage-close" | "browser-root-observed-publication" | "browser-root-rm-refusal";
const retainedChildren = new Set<object>();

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

function retentionFailureFrameSchema(scenario: string) {
  return z.strictObject({ scenario: z.literal(scenario), assertionsComplete: z.literal(false), failure: z.strictObject({
    name: failureNameSchema, locations: z.array(locationSchema).max(8), causes: z.array(failureCauseSchema).max(20),
  }) });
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
  const pending = [error], seen = new Set<unknown>(), causes = new Set<string>();
  while (pending.length > 0) {
    const failure = pending.pop();
    if (!(failure instanceof Error) || seen.has(failure)) continue;
    seen.add(failure);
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
    pending.push(failure.cause);
    if (failure instanceof AggregateError) { const nested: readonly unknown[] = failure.errors; pending.push(...nested); }
  }
  return retentionFailureFrameSchema(scenario).parse({ scenario, assertionsComplete: false,
    failure: { name: name.success ? name.data : "Error", locations, causes: [...causes].slice(0, 20) },
  });
}

export async function runCredentialSourceRetentionCase(scenario: CredentialSourceRetentionCase): Promise<void> {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const stoppedUpgrade = scenario.startsWith("stopped-upgrade-");
  const setupNonce = stoppedUpgrade || scenario === "worker-native-open" || scenario === "setup-protected-close" || scenario.startsWith("startup-upgrade-") || scenario.startsWith("browser-root-") ? randomUUID() : undefined;
  const setupWorkspace = setupNonce === undefined ? undefined : join(profile.workspace, `.${scenario}-${setupNonce}`);
  if (setupWorkspace !== undefined) mkdirSync(setupWorkspace, { mode: 0o700 });
  const child = fork(fileURLToPath(new URL("../processes/credential-source-retention-worker.ts", import.meta.url)),
    [String(profile.lifetime.port), profile.workspace, profile.admission.profileBinding.profileId, scenario, ...(setupNonce === undefined ? [] : [setupNonce])],
    { execArgv: ["--import", testProcessImport()], env: credentialKeychainTestEnvironment(process.env), stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const held = { profile, child, setupWorkspace }; retainedChildren.add(held);
  let stderrBytes = 0;
  child.stderr?.on("data", (bytes: Buffer) => { stderrBytes += bytes.length; if (stderrBytes > 65_536) child.kill("SIGKILL"); });
  const closed = once(child, "close").then(() => undefined);
  const events = on(child, "message", { signal: AbortSignal.timeout(scaledMs(20_000)) });
  const ownedWorkspaces = new Set<string>(setupWorkspace === undefined ? [] : [setupWorkspace]);
  const ownedSnapshots = new Set<string>();
  let messages = 0;
  let primary: unknown;
  try {
    await profile.lifetime.share(child);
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
    assert.equal(child.exitCode, null); assert.equal(child.signalCode, null);
  } catch (error) { primary = error; }
  try {
    if (child.exitCode === null && child.signalCode === null) assert.equal(child.kill("SIGKILL"), true);
    await closed;
    assert.equal(child.connected, false); assert.equal(stderrBytes, 0);
    await events.return?.();
    for (const path of ownedSnapshots) {
      rmSync(path, { recursive: true });
      assert.equal(existsSync(path), false);
    }
    for (const path of ownedWorkspaces) rmSync(path, { recursive: true });
    await profile.close(); retainedChildren.delete(held);
  } catch (error) {
    throw new AggregateError(primary === undefined ? [error] : [primary, error], "retention-child-kernel-closure-unproved", { cause: error });
  }
  if (primary !== undefined) throw primary instanceof Error ? primary : new Error("credential source child failed", { cause: primary });
}

export async function runCredentialPublicationCrashCase(boundary: "before" | "after"): Promise<void> {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const store = createCredentialStore({ admission: profile.admission, stateRoot: profile.stateRoot });
  const path = join(profile.stateRoot, "credentials", "protected.json"), before = readFileSync(path), revision = store.read().revision;
  const input = ProtectedSettingsApplyInputSchema.parse({ commandId: "11111111-1111-4111-8111-111111111111", writeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    commandFingerprint: "1".repeat(64), expectedRevision: revision, protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH,
    updatedAt: "2026-09-06T12:00:00.000Z", entries: { ucpathPassword: { set: "credential-store-private-one" } } });
  const scenario = `protected-crash-${boundary}`, nonce = randomUUID();
  const marker = join(profile.workspace, `.credential-publication-${nonce}.json`);
  const child = fork(fileURLToPath(new URL("../processes/credential-source-retention-worker.ts", import.meta.url)),
    [String(profile.lifetime.port), profile.workspace, profile.admission.profileBinding.profileId, scenario, nonce],
    { execArgv: ["--import", testProcessImport()], env: credentialKeychainTestEnvironment(process.env), stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const held = { profile, child }; retainedChildren.add(held);
  let stderrBytes = 0;
  child.stderr?.on("data", (bytes: Buffer) => { stderrBytes += bytes.length; if (stderrBytes > 65_536) child.kill("SIGKILL"); });
  const closed = once(child, "close");
  const events = on(child, "message", { signal: AbortSignal.timeout(scaledMs(20_000)) });
  let primary: unknown;
  try {
    await profile.lifetime.share(child);
    const result = await Promise.race([closed.then(value => ({ closed: value })), events.next().then(value => ({ message: value }))]);
    if ("message" in result) {
      const { failure } = retentionFailureFrameSchema(scenario).parse(result.message.value?.[0]);
      throw new Error(`credential-publication-crash-failed: ${scenario}; ${failure.name}; ${failure.causes.join(", ")}; ${failure.locations.join(", ")}`);
    }
    assert.deepEqual(z.tuple([z.number().int().nullable(), z.string().nullable()]).parse(result.closed), [null, "SIGKILL"]);
    assert.equal(stderrBytes, 0); assert.equal(child.connected, false);
    const receipt: unknown = JSON.parse(readFileSync(marker, "utf8"));
    assert.deepEqual(z.strictObject({ nonce: z.uuid(), scenario: z.string(), commandId: z.uuid(), expectedRevision: z.number().int().positive() }).parse(receipt),
      { nonce, scenario, commandId: input.commandId, expectedRevision: input.expectedRevision });
    const after = readFileSync(path);
    assert.equal(store.acceptedAt(input.commandId), boundary === "before" ? undefined : input.updatedAt);
    assert.equal(store.ownsCommandId(input.commandId), boundary === "after");
    if (boundary === "before") {
      assert.deepEqual(after, before);
      const retry = ProtectedSettingsApplyInputSchema.parse({ ...input, updatedAt: "2026-09-06T12:01:00.000Z" });
      assert.equal(store.apply(retry).state, "applied"); assert.equal(store.acceptedAt(input.commandId), retry.updatedAt);
      const bytes = readFileSync(path);
      assert.equal(store.apply({ ...retry, entries: { ucpathPassword: { set: "credential-store-private-two" } } }).state, "rejected");
      assert.deepEqual(readFileSync(path), bytes);
    } else {
      assert.notDeepEqual(after, before);
      assert.equal(store.read().entries.ucpathPassword?.value, "credential-store-private-one");
      assert.equal(store.verifyReplay(input).state, "applied");
      assert.equal(store.apply(input).state, "applied"); assert.deepEqual(readFileSync(path), after);
      const lock = join(profile.machine.stateRoot, "machine", "credential-keys", `.${profile.admission.profileBinding.profileId}.writer.lock`), lockBytes = readFileSync(lock);
      const blocked = store.apply(ProtectedSettingsApplyInputSchema.parse({ ...input, commandId: "22222222-2222-4222-8222-222222222222", writeId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", expectedRevision: revision + 1 }));
      assert.deepEqual(blocked, { state: "rejected", code: "lock-unavailable", message: "credential store lock is unavailable" });
      assert.deepEqual(readFileSync(lock), lockBytes); assert.deepEqual(readFileSync(path), after);
    }
  } catch (error) { primary = error; }
  try {
    if (child.exitCode === null && child.signalCode === null) assert.equal(child.kill("SIGKILL"), true);
    await closed;
    assert.equal(child.connected, false); assert.equal(stderrBytes, 0);
    await events.return?.();
    await profile.close(); retainedChildren.delete(held);
  } catch (error) { throw new AggregateError(primary === undefined ? [error] : [primary, error], "credential-crash-child-kernel-closure-unproved", { cause: error }); }
  if (primary !== undefined) throw primary instanceof Error ? primary : new Error("credential source child failed", { cause: primary });
}

export type LogoutSettlementCase = "collision" | "prepared" | "commit-intent" | "after-commit" | "done" | "ready" | "unlink" | "writer-close" | "third-image" | "unknown-copy" | "live-process" | "browser-root" | "key-replacement" | "snapshot-disposal" | "process-observation" | "unknown" | "browser-busy" | "browser-unproved" | "process-root-copy" | "exited-process";

export async function runLogoutSettlementCase(boundary: LogoutSettlementCase, predecessor = false): Promise<void> {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const profileId = profile.admission.profileBinding.profileId, port = profile.lifetime.port, machineRoot = profile.machine.stateRoot;
  const retained = [join(profile.stateRoot, "credentials", "protected.json"), join(profile.stateRoot, "credentials", "chatgpt-account.json"),
    join(machineRoot, "machine", "duo-credentials", `${profileId}.json`),
    join(machineRoot, "machine", "credential-keys", `${profileId}.json`)].map(path => ({ path, bytes: readFileSync(path) }));
  await profile.closeController();
  const nonce = randomUUID(), marker = join(profile.workspace, `.logout-publication-${nonce}.json`);
  const owned = { profile, boundary }; retainedChildren.add(owned);
  let childClosureProved = true;
  const ownedSnapshots = new Set<string>();
  async function stage(scenario: string, crash: boolean): Promise<number> {
    childClosureProved = false;
    const child = fork(fileURLToPath(new URL("../processes/credential-source-retention-worker.ts", import.meta.url)),
      [String(port), profile.workspace, profileId, scenario, nonce], { execArgv: ["--import", testProcessImport()],
        env: credentialKeychainTestEnvironment(process.env), stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const closed = once(child, "close");
    const events = on(child, "message", { signal: AbortSignal.timeout(scaledMs(20_000)) });
    let stderrBytes = 0, primary: unknown;
    child.stderr?.on("data", (bytes: Buffer) => { stderrBytes += bytes.length; if (stderrBytes > 65_536) child.kill("SIGKILL"); });
    try {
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
    } catch (error) { primary = error; }
    try {
      if (child.exitCode === null && child.signalCode === null) assert.equal(child.kill("SIGKILL"), true);
      await closed; childClosureProved = true; await events.return?.(); assert.equal(child.connected, false); assert.equal(stderrBytes, 0);
    } catch (error) { throw new AggregateError(primary === undefined ? [error] : [primary, error], "logout-child-kernel-closure-unproved", { cause: error }); }
    if (primary !== undefined) {
      if (boundary === "exited-process") childClosureProved = false;
      throw primary instanceof Error ? primary : new Error("logout child failed", { cause: primary });
    }
    assert.ok(child.pid); return child.pid;
  }
  try {
    const poison = ["collision", "writer-close", "unknown-copy", "live-process", "browser-root", "key-replacement", "snapshot-disposal", "process-observation", "browser-busy", "browser-unproved", "process-root-copy", "exited-process"].includes(boundary);
    const prefix = !poison || boundary === "key-replacement" || boundary === "collision";
    let sourceOperationId: string | undefined;
    if (prefix) {
      const sourcePid = await stage(predecessor ? boundary === "collision" ? "logout-seed-predecessor-collision" : boundary === "unknown" ? "logout-seed-predecessor-unknown" : "logout-seed-predecessor"
        : boundary === "unknown" ? "logout-seed-unknown" : "logout-seed", true);
      if (predecessor) retained[0].bytes = readFileSync(retained[0].path);
      const source = z.object({ nonce: z.uuid(), operationId: z.uuid(), runId: z.uuid(), workerId: z.string(), processId: z.number().int().positive() })
        .parse(JSON.parse(readFileSync(join(profile.workspace, `.logout-source-${nonce}.json`), "utf8")));
      assert.equal(source.nonce, nonce); assert.equal(source.processId, sourcePid); sourceOperationId = source.operationId;
    }
    if (predecessor && process.platform === "win32" && boundary !== "unknown" && boundary !== "key-replacement" && boundary !== "collision") {
      await stage("logout-predecessor-windows-refusal", false);
      for (const item of retained) assert.deepEqual(readFileSync(item.path), item.bytes);
      await profile.close(); retainedChildren.delete(owned); return;
    }
    const faultPid = await stage(`logout-${boundary}`, !poison && boundary !== "unknown");
    assert.equal(existsSync(join(machineRoot, "machine", "erasures", `${profileId}.json`)), false);
    for (const item of retained) assert.deepEqual(readFileSync(item.path), item.bytes);
    if (!poison && boundary !== "unknown") {
      const receipt = z.strictObject({ nonce: z.uuid(), scenario: z.literal(`logout-${boundary}`), operationId: z.uuid(), profileId: z.uuid(), phase: z.literal(boundary === "third-image" ? "commit-intent" : boundary), settlement: LogoutSettlementSchema })
        .parse(JSON.parse(readFileSync(marker, "utf8")));
      assert.equal(receipt.nonce, nonce); assert.equal(receipt.profileId, profileId); assert.equal(receipt.operationId, sourceOperationId); assert.equal(receipt.settlement.processId, faultPid);
      if (boundary === "third-image") {
        const database = new DatabaseSync(profile.path);
        try { assert.equal(database.prepare("UPDATE database_states SET updated_at=? WHERE id=1").run("2026-10-21T12:02:00.000Z").changes, 1); }
        finally { database.close(); }
      }
      await stage("logout-resume", false);
      for (const [index, item] of retained.entries()) {
        if (predecessor && index === 0 && boundary !== "third-image") assert.notDeepEqual(readFileSync(item.path), item.bytes);
        else assert.deepEqual(readFileSync(item.path), item.bytes);
      }
    }
  } catch (error) {
    if (childClosureProved) { for (const path of ownedSnapshots) rmSync(path, { recursive: true }); await profile.close(); retainedChildren.delete(owned); }
    throw error;
  }
  for (const path of ownedSnapshots) rmSync(path, { recursive: true });
  await profile.close(); retainedChildren.delete(owned);
}


export async function runBrowserRootUnknownHandoffCase(): Promise<void> {
  const profile = await createBoundProfileFixture({ sharedMachine: true }), nonce = randomUUID();
  const workspace = join(profile.workspace, `.browser-root-unknown-${nonce}`);
  mkdirSync(workspace, { mode: 0o700 });
  const seedPath = join(profile.workspace, `.browser-root-unknown-${nonce}.seed.json`);
  const closedPath = join(profile.workspace, `.browser-root-unknown-${nonce}.closed.json`);
  const registryPath = join(workspace, rebuildRuntimeIsolation.stateRoot, "machine", "browser-roots.json");
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const held = { profile, workspace }; retainedChildren.add(held); let childClosureProved = true;
  async function stage(scenario: "browser-root-unknown-seed" | "browser-root-unknown-resume") {
    childClosureProved = false;
    const child = fork(fileURLToPath(new URL("../processes/credential-source-retention-worker.ts", import.meta.url)),
      [String(profile.lifetime.port), profile.workspace, profile.admission.profileBinding.profileId, scenario, nonce],
      { execArgv: ["--import", testProcessImport()], env: credentialKeychainTestEnvironment(process.env), stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const closed = once(child, "close"), events = on(child, "message", { signal: AbortSignal.timeout(scaledMs(20_000)) });
    let stderrBytes = 0, primary: unknown;
    child.stderr?.on("data", (bytes: Buffer) => { stderrBytes += bytes.length; if (stderrBytes > 65_536) child.kill("SIGKILL"); });
    let outcome: readonly [null, "SIGKILL"] | undefined;
    try {
      await profile.lifetime.share(child);
      const next = await Promise.race([events.next(), closed.then(() => { throw new Error("unknown-handoff-child-closed-before-proof"); })]);
      assert.equal(next.done, false);
      const message = z.union([z.strictObject({ scenario: z.literal(scenario), assertionsComplete: z.literal(true), nonce: z.literal(nonce),
        ...(scenario === "browser-root-unknown-seed" ? { keychain: z.array(z.tuple([z.string(), z.string()])) } : {}) }),
        retentionFailureFrameSchema(scenario)]).parse(next.value?.[0]);
      if (!message.assertionsComplete) throw new Error(`unknown-handoff-child-failed: ${scenario}; ${message.failure.name}; ${message.failure.locations.join(", ")}`);
      assert.equal(child.exitCode, null); assert.equal(child.signalCode, null);
      if (scenario === "browser-root-unknown-seed") {
        FakeKeyringEntry.import(z.array(z.tuple([z.string(), z.string()])).parse(message.keychain));
        const seed = z.object({ nonce: z.literal(nonce), processId: z.number().int().positive(), registryHash: z.string() }).parse(JSON.parse(readFileSync(seedPath, "utf8")));
        assert.equal(seed.processId, child.pid); assert.equal(hash(readFileSync(registryPath)), seed.registryHash);
        assert.equal(BrowserRootsSchema.parse(JSON.parse(readFileSync(registryPath, "utf8"))).roots[0]?.launch.state, "unknown");
      }
    } catch (error) { primary = error; }
    try {
      if (child.exitCode === null && child.signalCode === null) assert.equal(child.kill("SIGKILL"), true);
      const observed = await closed; childClosureProved = true;
      outcome = z.tuple([z.null(), z.literal("SIGKILL")]).parse(observed);
      assert.equal(child.connected, false); assert.equal(stderrBytes, 0); await events.return?.();
    } catch (error) { throw new AggregateError(primary === undefined ? [error] : [primary, error], "unknown-handoff-child-kernel-closure-unproved", { cause: error }); }
    if (primary !== undefined) throw primary instanceof Error ? primary : new Error("unknown handoff child failed", { cause: primary });
    assert.ok(child.pid && outcome); return { processId: child.pid, code: outcome[0], signal: outcome[1] };
  }
  try {
    const actualClose = await stage("browser-root-unknown-seed"), seedBytes = readFileSync(seedPath);
    writeFileSync(closedPath, JSON.stringify({ nonce, ...actualClose, seedHash: hash(seedBytes) }), { mode: 0o600, flag: "wx", flush: true });
    await stage("browser-root-unknown-resume");
  } catch (error) {
    if (childClosureProved) { rmSync(workspace, { recursive: true }); await profile.close(); retainedChildren.delete(held); }
    throw error;
  }
  rmSync(workspace, { recursive: true }); await profile.close(); retainedChildren.delete(held);
}
