import { RuntimeAlreadyRunningError, RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { type spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { vi } from "vitest";
import { FakeKeyringEntry } from "../credential-keychain-fake.js";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { dirname, join } from 'node:path';
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";

function isNotOurProcess(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "ESRCH" || code === "EPERM";
}

export async function waitForAttemptProcessExit(pid: number): Promise<void> {
  await vi.waitFor(() => {
    assert.throws(() => process.kill(pid, 0), isNotOurProcess, "attempt process still present");
    assert.throws(() => process.kill(-pid, 0), isNotOurProcess, "attempt process group still present");
  });
}

export type HeldRoot = Readonly<{
  kind: "root" | "inherited-child";
  inspect(input: Readonly<{ repoRoot: string; authorityPath: string; stateRoot: string; port: number; manifestPath: string;
    closeRootListener(): Promise<void> }>): Promise<void>;
}>;

export async function spawnAttempt(
  state: { launchAttempt(port: number, mode: string, backup: string[], scratch: string): ReturnType<typeof spawn>;
    retainedAttemptScratch: Set<string>; register(child: ReturnType<typeof spawn>, ending: Promise<readonly PromiseSettledResult<unknown>[]>): void },
  heldRoot?: HeldRoot, accounting?: Readonly<{ backupAfterCommit: boolean }>, options: Readonly<{ crashedHolder?: true }> = {},
) {
  if (options.crashedHolder === true) assert.equal(heldRoot, undefined);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'relay-restore-attempt-')));
  state.retainedAttemptScratch.add(scratch);
  const portOwner = await RuntimeLifetimeLock.acquire(0), port = portOwner.port;
  await portOwner.close();
  const mode = options.crashedHolder === true ? 'crashed-holder' : heldRoot?.kind ?? 'root';
  const backup = accounting === undefined ? [] : [accounting.backupAfterCommit ? 'after' : 'before'];
  const child = state.launchAttempt(port, mode, backup, scratch);
  const ending = Promise.allSettled([once(child, 'exit'), once(child, 'close')]);
  state.register(child, ending);
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
  return { scratch, port, child, ending, stdout, stderr };
}

type Attempt = Awaited<ReturnType<typeof spawnAttempt>>;

async function readReceipt({ child, ending, port, scratch }: Attempt) {
  const awaitingReceipt = Promise.race([once(child, 'message'), ending.then(() => {
    throw new Error('storage-restore-attempt-worker-exited-before-checkpoint');
  })]);
  const message: unknown = (await awaitingReceipt)[0];
  const receipt = z.strictObject({ state: z.literal('attempting'), workspace: z.string().min(1),
    stateRoot: z.string().min(1), authorityPath: z.string().min(1), profileId: z.string().min(1),
    installationId: z.uuid(), workerId: z.string().min(1), processLockRoot: z.string().min(1),
    keychain: z.array(z.tuple([z.string().min(1), z.string().min(1)])).length(1), manifestPath: z.string().min(1), beforeManifestPath: z.string().min(1),
    pid: z.number().int().positive(),
    claimGeneration: z.number().int().positive(), runId: z.string().min(1),
    databaseClosed: z.literal(true), retained: z.literal(true) }).parse(message);
  assert.equal(receipt.pid, child.pid);
  assert.equal(realpathSync(receipt.workspace), receipt.workspace);
  assert.equal(dirname(receipt.workspace), scratch);
  assert.equal(receipt.processLockRoot, join(receipt.workspace, rebuildRuntimeIsolation.processLockRoot));
  assert.equal(receipt.authorityPath, join(receipt.stateRoot, "state.db"));
  await assert.rejects(async () => {
    const competing = await RuntimeLifetimeLock.acquire(port);
    try { assert.fail("attempt controller listener was not retained"); }
    finally { await competing.close(); }
  }, RuntimeAlreadyRunningError);
  assert.equal(receipt.stateRoot, join(receipt.workspace, rebuildRuntimeIsolation.stateRoot, "profiles", receipt.profileId));
  assert.equal(dirname(receipt.manifestPath), join(receipt.stateRoot, "backups", "authority"));
  assert.equal(dirname(receipt.beforeManifestPath), join(receipt.stateRoot, "backups", "authority"));
  assert.equal(receipt.keychain[0]?.[0], `Relay:${receipt.installationId}:${receipt.profileId}`);
  FakeKeyringEntry.import(receipt.keychain);
  return receipt;
}

export async function stopAttempt(attempt: Attempt, heldRoot?: HeldRoot) {
  const { child, ending, port } = attempt;
  const receipt = await readReceipt(attempt);
  const nextMessage = () => Promise.race([once(child, 'message'), ending.then(() => {
    throw new Error('storage-restore-attempt-worker-exited-before-release');
  })]);
  if (heldRoot !== undefined) {
    await heldRoot.inspect({ repoRoot: receipt.workspace, authorityPath: receipt.authorityPath, stateRoot: receipt.stateRoot,
      port, manifestPath: receipt.manifestPath, async closeRootListener() {
        assert.equal(heldRoot.kind, "inherited-child");
        const closed = nextMessage(); child.send({ state: "close-root-listener" });
        assert.deepEqual((await closed)[0], { state: "root-listener-closing" });
      } });
    if (heldRoot.kind === "inherited-child") {
      const closed = nextMessage(); child.send({ state: "release-inherited" });
      assert.deepEqual((await closed)[0], { state: "inherited-closed" });
    }
  }
  assert.equal(child.exitCode, null); assert.equal(child.signalCode, null);
  process.kill(-receipt.pid, 0);
  assert.equal(child.kill('SIGKILL'), true);
  const ended = await ending;
  for (const result of ended) {
    if (result.status !== 'fulfilled') throw result.reason;
    assert.equal(result.status, 'fulfilled');
    assert.deepEqual(result.value, [null, 'SIGKILL']);
  }
  await waitForAttemptProcessExit(receipt.pid);
  const descriptors = spawnSync('lsof', ['-nP', '-t', '+D', receipt.workspace], { encoding: 'utf8' });
  assert.equal(descriptors.error, undefined);
  assert.equal(descriptors.status, 1);
  assert.equal(descriptors.stdout, '');
  assert.equal(descriptors.stderr, '');
  return receipt;
}

export function pretendAliveIdentity(pid: number) {
  return {
    state: "alive" as const,
    identity: { platform: "darwin" as const, startToken: `synthetic-${String(pid)}` },
  };
}

export function deadPid(): number {
  for (let candidate = 2 ** 21; candidate < 2 ** 21 + 512; candidate += 1) {
    if (!pidExists(candidate)) return candidate;
  }
  throw new Error("could not find a dead pid to stand in for a crashed worker");
}

function pidExists(pid: number): boolean {
  const outcome = probePid(pid);
  return outcome.state === "present";
}

function probePid(pid: number): Readonly<{ state: "present" | "absent" }> {
  try {
    process.kill(pid, 0);
    return { state: "present" };
  } catch (error) {
    return { state: isNotOurProcess(error) ? "absent" : "present" };
  }
}
