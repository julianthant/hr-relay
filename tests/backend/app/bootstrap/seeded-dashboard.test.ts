import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { seededClosureCode, runEphemeralSeeded, seededDashboardApp } from "../../../../src/backend/app/bootstrap/seeded-dashboard.js";
import { SectionUnavailableError } from "../../../../src/backend/runs/commands/refusals.js";

vi.mock("../../../../src/backend/app/config/runtime-isolation.js", async original => ({
  ...await original<typeof import("../../../../src/backend/app/config/runtime-isolation.js")>(), runtimeProfile: "development",
}));

it("refuses a relative store before binding ephemeral seeded ports", async () => {
  await assert.rejects(runEphemeralSeeded("relative-store"), { name: "SeededLaunchRefusedError", field: "storeDirectory" });
});

describe("seeded closure", () => {
  it("exits after a proved closure and exits non-zero when closure fails", async () => {
    assert.equal(await seededClosureCode(Promise.resolve()), 0);
    assert.equal(await seededClosureCode(Promise.reject(new Error("dashboard-seeded-closure-unproved"))), 1);
  });
});

it("checks seeded public reads against the assigned backend and preview ports before reading the scenario", async () => {
  const profile = { state: "signed-out", signUpRequired: true } as const;
  const ports = { backendPort: 0, frontendPort: 4101 };
  const scenario = vi.fn(() => "signed-out");
  const app = seededDashboardApp({ profile }, ports, [], scenario);
  ports.backendPort = 4100;
  const host = "localhost:4101";
  const refused: HeadersInit[] = [{ host: "localhost:4102" }, { host, origin: "https://foreign.invalid" }];
  for (const path of ["/api/v1/environment", "/api/v1/profile/state"]) {
    for (const headers of refused) {
      assert.equal((await app.request(path, { headers })).status, 403);
    }
  }
  assert.equal(scenario.mock.calls.length, 0);
  const response = await app.request("/api/v1/environment", { headers: { host, origin: `http://${host}` } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { kind: "installed", profile: "development", scenario: "signed-out" });
  assert.deepEqual(await (await app.request("/api/v1/profile/state", { headers: { host: "127.0.0.1:4100" } })).json(), profile);
  assert.equal((await app.request("/api/v1/unknown")).status, 404);
});

it("prints an unexpected seeded error and not a refusal", async () => {
  const profile = { state: "signed-out", signUpRequired: true } as const;
  let failure = new Error("sample read broke");
  const app = seededDashboardApp({ profile }, { backendPort: 4100 }, [], () => { throw failure; });
  const request = () => app.request("/api/v1/environment", { headers: { host: "127.0.0.1:4100" } });
  const written = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    assert.equal((await request()).status, 500);
    assert.deepEqual(written.mock.calls, [[`${failure.stack}\n`]]);
    written.mockClear();
    failure = new SectionUnavailableError("refused");
    assert.equal((await request()).status, 409);
    assert.deepEqual(written.mock.calls, []);
  } finally {
    written.mockRestore();
  }
});
