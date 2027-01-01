import { afterAll, afterEach, expect, it } from "vitest";
import { createDashboardStreamHub, type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { notificationWireOf, type NotificationWire } from "../../../../../src/models/dashboard/notification-wire.js";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import { DAY, makeWorld, notificationRecordOf, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());
const worlds: DashboardWorld[] = [], hubs: DashboardStreamHub[] = [];
afterEach(async () => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const world of worlds.splice(0)) await world.dispose();
});

it("signals once, after the first client's queue and notification frames have left, across two clients", async () => {
  const w = await makeWorld({ profileFixture: profileFixtures.create });
  worlds.push(w);
  const notices = [notificationWireOf(notificationRecordOf({ seed: 1, title: "Notice", lastSeenAt: w.clock.now().toISOString() }), w.clock.nowMs())];
  const inbox = Promise.withResolvers<NotificationWire[]>();
  const sent: string[] = [];
  const hub = createDashboardStreamHub({
    projection: w.projection,
    backfillGaps: { detected: () => { throw new Error("no gap is expected"); } },
    notificationList: { read: () => inbox.promise, onChange: () => () => {} },
    onFirstSnapshotSent: () => { sent.push("signal"); },
  });
  hubs.push(hub);

  const first = await hub.connect({ day: DAY });
  sent.push(...first.initial.map(envelope => envelope.type));
  const notifications = first.next();
  inbox.resolve(notices);
  sent.push((await notifications)?.type ?? "closed");
  expect(sent).toEqual(["hello", "snapshot", "change"]);

  while (first.pending > 0) sent.push((await first.next())?.type ?? "closed");
  expect(sent).toEqual(["hello", "snapshot", "change", "health"]);

  const idle = first.next();
  expect(sent).toEqual(["hello", "snapshot", "change", "health", "signal"]);

  const second = await hub.connect({ day: DAY });
  while (second.pending > 0) await second.next();
  const alsoIdle = second.next();
  expect(sent.filter(entry => entry === "signal")).toHaveLength(1);
  first.close();
  second.close();
  await Promise.all([idle, alsoIdle]);
});
