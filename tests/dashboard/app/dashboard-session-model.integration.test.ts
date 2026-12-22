// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { useDashboardRouting } from "../../../src/dashboard/app/dashboard-session-model.js";
import type { RouteSetter } from "../../../src/dashboard/app/navigation/view-route-model.js";
import { PublicProfileStateSchema, type PublicProfileState } from "../../../src/models/profiles/public-profile.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const person = (profileId: string, epoch: number): PublicProfileState => PublicProfileStateSchema.parse({ state: "active", profileId, epoch, duoState: "ready" });
const FIRST = person("00000000-0000-4000-8000-000000000001", 1);
const SAME_PERSON_LATER = person("00000000-0000-4000-8000-000000000001", 3);
const SECOND = person("00000000-0000-4000-8000-000000000002", 2);
const SIGNED_OUT: PublicProfileState = { state: "signed-out" };
const READ_FAILED = PublicProfileStateSchema.parse({ state: "error", code: "DASHBOARD_READ_FAILED" });
const VIEW = encodeURIComponent(JSON.stringify({ launchServed: "person-lookup", launchStage: "Start", search: true }));
const IN_ACCOUNT = `?day=2026-10-21&start=1&settings=account&settingsTarget=protected.ucpathUserId&settingsFrom=run&view=${VIEW}`;
const RETURNED = `?day=2026-10-21&start=1&view=${VIEW}`;
const CURSOR = "hrDashboardRouteCursor";
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
});

async function openRouting() {
  await act(async () => root?.unmount());
  const mounted = createRoot(document.body.appendChild(document.createElement("div")));
  root = mounted;
  const seen: { routing?: ReturnType<typeof useDashboardRouting> } = {};
  function Routing({ profile }: { profile: PublicProfileState | undefined }) {
    seen.routing = useDashboardRouting({ profile });
    return null;
  }
  return {
    profile: (profile: PublicProfileState | undefined) => act(async () => mounted.render(createElement(Routing, { profile }))),
    navigate: (...args: Parameters<RouteSetter>) => act(async () => seen.routing?.setRoute(...args)),
    route: () => seen.routing?.route,
  };
}

function assertLaunchForgotten(route: ReturnType<Awaited<ReturnType<typeof openRouting>>["route"]>) {
  assert.ok(route);
  assert.deepEqual([route.start, route.settings, route.settingsTarget, route.settingsFrom], [false, undefined, undefined, undefined]);
  assert.deepEqual([route.view?.launchServed, route.view?.launchStage], [undefined, undefined]);
  assert.equal(route.view?.search, true);
  assert.doesNotMatch(location.search, /start=|settings|launch/u);
  assert.match(location.search, /day=2026-10-21/u);
}

const switches = [
  { name: "another person", profiles: [FIRST, SECOND] },
  { name: "another person after sign-out", profiles: [FIRST, SIGNED_OUT, SECOND] },
  { name: "a later session of the same person", profiles: [FIRST, SAME_PERSON_LATER] },
];
it.each(switches.flatMap(entry => [{ at: "during Account", search: IN_ACCOUNT }, { at: "after the return", search: RETURNED }].map(place => ({ ...entry, ...place }))))(
  "forgets the pending launch for $name $at", async ({ profiles, search }) => {
    window.history.replaceState(null, "", `/${search}`);
    const app = await openRouting();
    for (const profile of [undefined, ...profiles]) await app.profile(profile);
    assertLaunchForgotten(app.route());
  });

it.each([IN_ACCOUNT, RETURNED])("keeps the pending launch through a reload and a failed profile read in one workspace", async search => {
  window.history.replaceState(null, "", `/${search}`);
  for (let load = 0; load < 2; load += 1) {
    const app = await openRouting();
    for (const profile of [undefined, FIRST, READ_FAILED, FIRST]) await app.profile(profile);
    assert.equal(app.route()?.start, true);
    assert.equal(app.route()?.view?.launchStage, "Start");
    assert.equal(app.route()?.settingsFrom, search === IN_ACCOUNT ? "run" : undefined);
  }
});

it.each([[SECOND], [SIGNED_OUT, SECOND], [SAME_PERSON_LATER]])("forgets a launch reloaded into another workspace session %#", async (...profiles) => {
  window.history.replaceState(null, "", `/${IN_ACCOUNT}`);
  const first = await openRouting();
  await first.profile(FIRST);
  assert.equal(first.route()?.start, true);
  const second = await openRouting();
  for (const profile of [undefined, ...profiles]) await second.profile(profile);
  assertLaunchForgotten(second.route());
});

it("keeps a link without an owner through sign-in, then forgets it for the next person", async () => {
  window.history.replaceState(null, "", `/${RETURNED}`);
  const app = await openRouting();
  await app.profile(SIGNED_OUT);
  await app.profile(FIRST);
  assert.equal(app.route()?.start, true);
  assert.equal(app.route()?.view?.launchStage, "Start");
  await app.profile(SECOND);
  assertLaunchForgotten(app.route());
});

it.each([false, true])("forgets the previous person's launch in Back entries, reloaded = %s", async reloaded => {
  window.history.replaceState({ [CURSOR]: 1 }, "", "/?day=2026-10-21");
  let app = await openRouting();
  await app.profile(FIRST);
  await app.profile(SECOND);
  if (reloaded) {
    app = await openRouting();
    await app.profile(SECOND);
  }
  await act(async () => {
    window.history.replaceState({ [CURSOR]: 0 }, "", `/${RETURNED}`);
    window.dispatchEvent(new PopStateEvent("popstate", { state: { [CURSOR]: 0 } }));
  });
  assertLaunchForgotten(app.route());
});

it("keeps the next person's own launch in Back entries", async () => {
  window.history.replaceState({ [CURSOR]: 1 }, "", "/?day=2026-10-21");
  const app = await openRouting();
  await app.profile(FIRST);
  await app.profile(SECOND);
  await app.navigate({ start: true, day: "2026-10-21", view: { launchServed: "person-lookup", launchStage: "Start" } });
  const entry: unknown = window.history.state, search = location.search;
  await app.navigate({ start: false, day: "2026-10-21" });
  await act(async () => {
    window.history.replaceState(entry, "", `/${search}`);
    window.dispatchEvent(new PopStateEvent("popstate", { state: entry }));
  });
  assert.equal(app.route()?.start, true);
  assert.equal(app.route()?.view?.launchStage, "Start");
});
