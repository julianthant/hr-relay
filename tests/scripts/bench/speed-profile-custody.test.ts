import { beforeEach, expect, it, vi } from "vitest";
import { verifySpeedCustody } from "../../../scripts/bench/speed-profile-custody.js";

const refusal = /^speed-profile-custody-required: timing-window$/;
const fleet = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), execFileSync: fleet,
}));
beforeEach(() => { fleet.mockReset(); });

it("checks the calling session through Fleet without taking or releasing custody", () => {
  fleet.mockReturnValue("timing-window measurement started\n");
  verifySpeedCustody("darwin");
  expect(fleet).toHaveBeenCalledExactlyOnceWith("fleet", ["custody", "started", "timing-window", "--operator"],
    expect.objectContaining({ timeout: 10_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
});

it.each(["missing caller", "stale dispatch", "different terminal", "not held", "wrong host", "Fleet unavailable"])(
  "fails closed when Fleet rejects the session for %s", reason => {
    fleet.mockImplementation(() => { throw new Error(reason); });
    expect(() => verifySpeedCustody("darwin")).toThrow(refusal);
  });

it.each(["", "other-window measurement started", "timing-window released"])("rejects an unexpected receipt %j", receipt => {
  fleet.mockReturnValue(receipt);
  expect(() => verifySpeedCustody("darwin")).toThrow(refusal);
});

it("refuses other platforms before calling Fleet", () => {
  expect(() => verifySpeedCustody("linux")).toThrow(refusal);
  expect(fleet).not.toHaveBeenCalled();
});
