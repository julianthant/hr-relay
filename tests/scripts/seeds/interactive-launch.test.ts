import { expect, it } from "vitest";
import { rehearsalEnvironment } from "../../../scripts/seeds/interactive-launch.js";

const store = "/rehearsal/store";

it.each(["darwin", "linux"] as const)("points %s at a home beside the store and publishes no display", platform => {
  expect(rehearsalEnvironment(store, platform)).toEqual({ HOME: "/rehearsal/store.home", HRAUTO_HOST_PRIMARY_DISPLAY: "none" });
});

it("moves the Windows user profile with the home", () => {
  expect(rehearsalEnvironment(store, "win32")).toMatchObject({ HOME: "/rehearsal/store.home", USERPROFILE: "/rehearsal/store.home" });
});
