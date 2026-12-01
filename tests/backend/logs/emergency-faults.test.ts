import assert from "node:assert/strict";
import { existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe,it } from "vitest";
import { appendEmergencyFault, withEmergencyTimelineWriter } from "../../../src/backend/logs/emergency-faults.js";
import { importLocalDebugLog } from "../../../src/backend/storage/events/local-debug-log.js";
import { debugTimelineFixture as fixture } from "../../support/helpers/backend/debug-timeline-fixture.js";
import { manualClock } from "../../../src/rules/time/clock.js";
const AT = new Date("2026-10-10T12:00:00.000Z");
const committed = () => Promise.resolve();
describe("bounded native debug events", () => {
  it("imports emergency IDs deterministically and keeps unresolved bytes on failed verification", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-emergency-"));
    try {
      const { records, repository } = fixture();
      appendEmergencyFault({ stateRoot: root, build: "test", code: "DATABASE_UNAVAILABLE", error: new Error("token=CANARY"), now: AT,
        area: "worker-startup", reason: "database-unavailable" });
      const get = repository.get.bind(repository); repository.get = () => undefined;
      await assert.rejects(importLocalDebugLog(root, repository, committed), /verification-failed/u);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), true);
      repository.get = get;
      assert.equal(await importLocalDebugLog(root, repository, committed), 1); assert.equal(records.length, 1);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), false);
      assert.equal(JSON.stringify(records).includes("CANARY"), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("spools only actual unavailable writer faults and preserves the original failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-emergency-"));
    try {
      const { repository } = fixture();
      const unavailable = Object.assign(new Error("token=CANARY"), { code: "ERR_INVALID_STATE" });
      repository.append = () => { throw unavailable; };
      const writer = withEmergencyTimelineWriter(repository, { stateRoot: root, clock: manualClock(AT), build: "test" });
      assert.throws(() => writer.append({}), error => error === unavailable);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), true);
      const stored = fixture(); assert.equal(await importLocalDebugLog(root, stored.repository, committed), 1);
      assert.equal(JSON.stringify(stored.records).includes("CANARY"), false);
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
      appendEmergencyFault({ stateRoot: root, build: "test", code: "DATABASE_UNAVAILABLE", error: new Error("boot"), now: AT,
        area: "worker-startup", reason: "database-unavailable" });
      const handed: unknown[] = [];
      const { repository } = fixture();
      repository.append = input => { handed.push(input); return { state: "logged" }; };
      await assert.rejects(importLocalDebugLog(root, repository, () => Promise.reject(new Error("worker-log-flush-deadline"))), /flush-deadline/u);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), true, "a writer that never committed leaves the file for a retry");
      assert.equal(await importLocalDebugLog(root, repository, committed), 1);
      assert.equal(existsSync(join(root, "logs/boot.jsonl")), false);
      assert.equal(handed.length, 2, "the retry hands the same row over again");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses oversized and malformed emergency files without adopting them", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-emergency-"));
    try {
      mkdirSync(join(root, "logs")); writeFileSync(join(root, "logs/boot.jsonl"), "x".repeat(5 * 1024 * 1024 + 1));
      const { repository, records } = fixture();
      await assert.rejects(importLocalDebugLog(root, repository, committed), /cap-exceeded/u);
      writeFileSync(join(root, "logs/boot.jsonl"), '{"old":true}\n');
      await assert.rejects(importLocalDebugLog(root, repository, committed), /boot-log-invalid/u); assert.equal(records.length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
