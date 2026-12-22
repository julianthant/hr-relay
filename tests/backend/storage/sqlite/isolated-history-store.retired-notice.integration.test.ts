import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createNotificationInbox } from "../../../../src/backend/runs/notifications/inbox.js";
import { importIsolatedProfileData } from "../../../../src/backend/storage/maintenance/isolated-library-import.js";
import { ReadLaneReadError } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { plantRetiredIntegrityNotice } from "../../../support/fixtures/storage/retired-integrity-notice.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { lane } from "../../../support/helpers/backend/model-replica.js";
import { createBackupFixtures } from "../../../support/helpers/storage/backup-fixtures.js";

const clock = manualClock(new Date("2026-12-13T12:00:00.000Z"));
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, clock);
const PRIVATE_TITLE = "Pat Fictional storage notice";

async function copyWithRetiredNotice(format: "previous" | "current") {
  const source = await openCurrentWorld(), copy = await openCurrentWorld();
  source.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  source.database.authority.runs.enqueue(runRecordOf({ seed: 884, enqueuedAt: clock.now().toISOString() }));
  const kept = createNotificationInbox({ authority: source.database, clock, ids: sequentialIdFactory("a"), actorId: LOCAL_OPERATOR_ACTOR_ID })
    .record({ kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: "a".repeat(64) });
  const backup = await takeBackup(source);
  await importIsolatedProfileData(copy.admission, copy.database, { source: { manifestPath: backup.manifestPath,
    binding: source.admission.profileBinding }, destination: copy.admission.profileBinding }, clock);
  const keptId = kept.notification.notificationId;
  const archivePath = join(copy.stateRoot, "files", "imported-history.sqlite");
  {
    using archive = new DatabaseSync(archivePath);
    plantRetiredIntegrityNotice(archive, keptId, PRIVATE_TITLE);
    if (format === "previous") archive.exec("UPDATE history_header SET format=2");
  }
  return { database: copy.database, history: copy.database.history.dashboardHistory(), keptId, archivePath };
}

it("removes a retired integrity notice from an archive already at the current schema and serves the list", async () => {
  const { database, history, keptId, archivePath } = await copyWithRetiredNotice("previous");
  const { host, settle } = lane(database, { history });
  const opened = host.readModel.open("notification-list", AbortSignal.timeout(5_000));
  settle();
  expect(await opened).toContain(keptId);
  expect(history.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID).map(notice => notice.notificationId)).toEqual([keptId]);
  using archive = new DatabaseSync(archivePath, { readOnly: true });
  expect(archive.prepare("SELECT format FROM history_header").get()?.format).toBe(3);
  expect(archive.prepare("SELECT id FROM notifications").all().map(row => row.id)).toEqual([keptId]);
});

it("refuses the whole list for one unreadable archived notice and names the schema place without its values", async () => {
  const { database, history } = await copyWithRetiredNotice("current");
  const { host, settle } = lane(database, { history });
  const refusal = host.readModel.open("notification-list", AbortSignal.timeout(5_000)).then(() => undefined, (error: unknown) => error);
  settle();
  const error = await refusal;
  expect(error).toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  expect(ReadLaneReadError.causeCode(error)).toBe("SCHEMA_INVALID");
  const detail = ReadLaneReadError.causeDetail(error);
  expect(detail).toContain("invalid_value at *.event.concern");
  expect(detail).not.toContain("Fictional");
  expect(detail).not.toContain("integrity-check");
});
