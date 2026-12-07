import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { z } from "zod";
import { RuntimeLifetimeLock, RuntimeAlreadyRunningError } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure } from "../../../src/backend/storage/source-closure.js";
import { contains } from "./source-retention-assertions.js";

const retainedSetupOwners = new Set<object>();
export async function runSetupProtectedClose(workspace: string, crashNonce: string | undefined): Promise<void> {
  const nonce = z.uuid().parse(crashNonce);
  const { createBoundProfileFixture } = await import("../helpers/admission-fixture.js");
  const ownedWorkspace = fs.realpathSync(join(workspace, `.setup-protected-close-${nonce}`));
  type RuntimeInstanceType = Awaited<ReturnType<typeof RuntimeLifetimeLock.acquire>>;
  const owner = await RuntimeLifetimeLock.acquire(0), successors: RuntimeInstanceType[] = [];
  const held = { ownedWorkspace, owner, successors }; retainedSetupOwners.add(held);
  const open = fs.openSync, close = fs.closeSync, read = fs.readSync, remove = fs.rmSync;
  const fault = new Error("fixture-setup-protected-native-close-refused");
  let descriptor: number | undefined, source: string | undefined, before: Buffer | undefined;
  let identity: ReturnType<typeof fs.fstatSync> | undefined, closes = 0, removals = 0, removalBaseline: number | undefined;
  fs.openSync = (...args) => {
    const fd = open(...args), flags = args[1], path = args[0];
    const readOnly = flags === "r" || typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0;
    if (descriptor === undefined && readOnly && typeof path === "string" && path.startsWith(ownedWorkspace + sep) && path.endsWith(`${sep}credentials${sep}protected.json`)) {
      const opened = fs.fstatSync(fd);
      assert.equal(opened.isFile(), true); descriptor = fd; source = path; identity = opened;
      before = Buffer.alloc(opened.size); assert.equal(read(fd, before, 0, before.length, 0), before.length);
    }
    return fd;
  };
  fs.closeSync = fd => {
    if (fd === descriptor) { if (removalBaseline === undefined) removalBaseline = removals; closes++; throw fault; }
    close(fd);
  };
  fs.rmSync = (path, options) => {
    if (String(path) === ownedWorkspace || String(path).startsWith(ownedWorkspace + sep)) removals++;
    remove(path, options);
  };
  syncBuiltinESMExports();
  let failure: unknown;
  try { await createBoundProfileFixture({ workspace: ownedWorkspace, lifetime: owner }); }
  catch (error) { failure = error; }
  assert.ok(descriptor !== undefined && source !== undefined && before !== undefined && identity !== undefined && removalBaseline !== undefined);
  const retainedDescriptor = descriptor, retainedSource = source, originalBytes = before, originalIdentity = identity;
  assert.equal(closes, 1); assert.equal(removals, removalBaseline); assert.equal(hasUnprovedSourceClosure(failure), true); assert.equal(contains(failure, fault), true);
  assertExactSetupClosure(failure, fault);
  const proveSource = () => {
    const fd = fs.fstatSync(retainedDescriptor), file = fs.lstatSync(retainedSource), bytes = Buffer.alloc(originalBytes.length);
    assert.equal(fd.dev, originalIdentity.dev); assert.equal(fd.ino, originalIdentity.ino); assert.equal(file.dev, originalIdentity.dev); assert.equal(file.ino, originalIdentity.ino);
    assert.equal(read(retainedDescriptor, bytes, 0, bytes.length, 0), bytes.length); assert.equal(bytes.equals(originalBytes), true); assert.equal(fs.readFileSync(retainedSource).equals(originalBytes), true);
    assert.equal(fs.existsSync(ownedWorkspace), true); assert.equal(closes, 1); assert.equal(removals, removalBaseline);
  };
  await assertSetupOwner({ owner, successors, fault, proveSource });
}

function assertExactSetupClosure(failure: unknown, fault: Error) {
  const pending: unknown[] = [failure], seen = new Set<unknown>(); let exactClosure = false;
  while (pending.length) {
    const error = pending.pop(); if (seen.has(error)) continue; seen.add(error);
    if (error instanceof AuthoritySourceClosureUnprovedError && error.errors.length === 1 && error.errors[0] === fault && error.cause === fault) exactClosure = true;
    if (error instanceof AggregateError) { const errors: readonly unknown[] = error.errors; pending.push(...errors); }
    if (error instanceof Error) pending.push(error.cause);
  }
  assert.equal(exactClosure, true);
}

async function assertSetupOwner({ owner, successors, fault, proveSource }: {
  owner: Awaited<ReturnType<typeof RuntimeLifetimeLock.acquire>>;
  successors: Awaited<ReturnType<typeof RuntimeLifetimeLock.acquire>>[];
  fault: Error;
  proveSource: () => void;
}) {
  proveSource();
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(owner.close(), error => hasUnprovedSourceClosure(error) && contains(error, fault));
    owner.assertHeld(); assert.throws(() => owner.assertRuntimeAvailable(), error => hasUnprovedSourceClosure(error) && contains(error, fault));
    await assert.rejects(async () => { const successor = await RuntimeLifetimeLock.acquire(owner.port); successors.push(successor); },
      error => error instanceof RuntimeAlreadyRunningError && error.cause instanceof Error && "code" in error.cause && error.cause.code === "EADDRINUSE");
    proveSource();
  }
}
