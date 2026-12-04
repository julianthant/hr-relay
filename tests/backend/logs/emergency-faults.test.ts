import assert from "node:assert/strict";
import { existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe,it } from "vitest";
import { appendEmergencyFault, withEmergencyTimelineWriter } from "../../../src/backend/logs/emergency-faults.js";
import { importLocalDebugLogViaWriter } from "../../../src/backend/storage/events/local-debug-log.js";
import { debugTimelineFixture as fixture } from "../../support/helpers/backend/debug-timeline-fixture.js";
import { manualClock } from "../../../src/rules/time/clock.js";
const AT = new Date("2026-10-10T12:00:00.000Z");
const fixtureReceipts = (repository: ReturnType<typeof fixture>["repository"]) => async (input: unknown) => {
  const result = repository.append(input);
  if (result.state === "queued") throw new Error("fixture-receipt-unavailable");
  return result.state;
};
describe("bounded native debug events", () => {
  it("imports emergency IDs deterministically and keeps unresolved bytes on failed verification", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-emergency-"));
    try {
      const { records, repository } = fixture();
      appendEmergencyFault({ stateRoot: root, build: "test", code: "DATABASE_UNAVAILABLE", now: AT,
        area: "worker-startup", reason: "database-unavailable" });
      await assert.rejects(importLocalDebugLogViaWriter(root, () => Promise.reject(new Error("log-writer-unavailable"))), /log-writer-unavailable/u);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), true);
      assert.equal(await importLocalDebugLogViaWriter(root, fixtureReceipts(repository)), 1); assert.equal(records.length, 1);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), false);
      assert.equal(JSON.stringify(records).includes("CANARY"), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("spools only actual unavailable writer faults and preserves the original failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-emergency-"));
    try {
      const { repository } = fixture();
      const unavailable = Object.assign(new Error("synthetic failure opening /private-fixture/state.db; token=CANARY"), { code: "ERR_INVALID_STATE" });
      unavailable.stack = `${unavailable.message}\n    at open (/private-stack-fixture/open.js:1:2)`;
      repository.append = () => { throw unavailable; };
      const writer = withEmergencyTimelineWriter(repository, { stateRoot: root, clock: manualClock(AT), build: "test" });
      assert.throws(() => writer.append({}), error => error === unavailable);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), true);
      assert.doesNotMatch(readFileSync(join(root, "logs/boot.jsonl"), "utf8"), /private-fixture|private-stack-fixture|synthetic failure opening/u);
      const stored = fixture(); assert.equal(await importLocalDebugLogViaWriter(root, fixtureReceipts(stored.repository)), 1);
      assert.equal(JSON.stringify(stored.records).includes("CANARY"), false);
      assert.equal(stored.records[0].payload.kind === "debug" ? stored.records[0].payload.event.code : undefined, "DATABASE_WRITER_UNAVAILABLE");
      assert.equal(stored.records[0].payload.kind === "debug" ? stored.records[0].payload.event.area : undefined, "timeline-writer");
      assert.equal(stored.records[0].payload.kind === "debug" ? stored.records[0].payload.event.reason : undefined, "database-unavailable");
      repository.append = () => { throw new Error("timeline-ordinary-cap-exceeded"); };
      const refused = withEmergencyTimelineWriter(repository, { stateRoot: root, clock: manualClock(AT), build: "test" });
      assert.throws(() => refused.append({}), /cap-exceeded/u);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("keeps boot files until the log writer commits the rows it was handed", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-emergency-"));
    try {
      appendEmergencyFault({ stateRoot: root, build: "test", code: "DATABASE_UNAVAILABLE", now: AT,
        area: "worker-startup", reason: "database-unavailable" });
      const handed: unknown[] = [];
      await assert.rejects(importLocalDebugLogViaWriter(root, async input => {
        handed.push(input);
        throw new Error("worker-log-flush-deadline");
      }), /flush-deadline/u);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), true, "a writer that never committed leaves the file for a retry");
      assert.equal(await importLocalDebugLogViaWriter(root, async input => { handed.push(input); return "inserted"; }), 1);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), false);
      assert.equal(handed.length, 2);
      assert.deepEqual(handed[0], handed[1], "the retry hands the same row over again");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses oversized and malformed emergency files without adopting them", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-emergency-"));
    try {
      mkdirSync(join(root, "logs")); writeFileSync(join(root, "logs/boot.jsonl"), "x".repeat(5 * 1024 * 1024 + 1));
      const { repository, records } = fixture();
      await assert.rejects(importLocalDebugLogViaWriter(root, fixtureReceipts(repository)), /cap-exceeded/u);
      writeFileSync(join(root, "logs/boot.jsonl"), '{"old":true}\n');
      await assert.rejects(importLocalDebugLogViaWriter(root, fixtureReceipts(repository)), /boot-log-invalid/u); assert.equal(records.length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
