import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { afterEach, it, vi } from "vitest";
import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { createCredentialDoctorFixtures } from "../../../support/helpers/credential-doctor-fixtures.js";

const cleanups: (() => void | Promise<void>)[] = [];
const { fixture } = createCredentialDoctorFixtures(cleanups);
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const context = { signal: new AbortController().signal, timeoutMs: 10_000, deadlineMonotonicMs: 10_000, redaction: "presence-only" as const };
const REFUSED_SCOPE = /^span corpus (?:parent \S+|path component 1) could not be entered relative to its held parent \(EACCES\)$/u;

function refuseFirstScopeEntry() {
  const chdir = process.chdir.bind(process);
  const entries = { refused: 0 };
  vi.spyOn(process, "chdir").mockImplementation((directory: string) => {
    if (entries.refused === 0 && !isAbsolute(directory) && directory !== "..") {
      entries.refused += 1;
      throw Object.assign(new Error("fixture scope refusal"), { code: "EACCES" });
    }
    chdir(directory);
  });
  return entries;
}

it("reports a refused state-root scope entry as an invalid span stream, then reconciles from the original working directory", async () => {
  const f = await fixture();
  const original = process.cwd();
  const entries = refuseFirstScopeEntry();
  const refused = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
  assert.equal(entries.refused, 1);
  assert.equal(process.cwd(), original);
  assert.equal(refused.authority.state, "healthy");
  assert.ok(refused.spanAuthority.state === "unavailable");
  assert.equal(refused.spanAuthority.cause.code, "span-stream-invalid");
  assert.match(refused.spanAuthority.cause.summary, REFUSED_SCOPE);
  assert.equal(refused.tombstoneOrdinals.state, "unavailable");
  vi.restoreAllMocks();

  const observed = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
  assert.equal(process.cwd(), original);
  assert.deepEqual(observed.spanAuthority, { state: "reconciled", streamRunCount: 0, liveRunCount: 0, deleted: [] });
  assert.deepEqual(observed.tombstoneOrdinals, { state: "available", findings: [] });
});

it("keeps authority.health unhealthy for a refused state-root scope entry, then healthy from the original working directory", async () => {
  const f = await fixture();
  const original = process.cwd();
  const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore);
  const entries = refuseFirstScopeEntry();
  const refused = await runner.run(context);
  assert.equal(entries.refused, 1);
  assert.equal(process.cwd(), original);
  assert.equal(refused.state, "unhealthy");
  assert.match(refused.summary, /^authority database inspection passed; span authority is unavailable \(span-stream-invalid\);/u);
  vi.restoreAllMocks();

  const observed = await runner.run(context);
  assert.equal(process.cwd(), original);
  assert.equal(observed.state, "healthy");
  assert.match(observed.summary, /and 0 span run\(s\) are reconciled \(0 deleted\)/u);
});
