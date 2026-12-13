import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { expect, it } from "vitest";
import { LANES } from "../../../scripts/bench/read-lanes-measure.js";
import { instrumentG4Host } from "../../../scripts/bench/read-lanes-g4-backend.js";
import { instrumentModelLaunch, instrumentModelStep, instrumentNotificationRefresh } from "../../../scripts/bench/read-lanes-notification-probe.js";

const compiled = (path: string) => transformSync(readFileSync(new URL(path, import.meta.url), "utf8"),
  { loader: "ts", format: "esm", target: "esnext", minifyWhitespace: true }).code;

it.each([
  { shape: "A", expected: ["navigation", "model"] },
  { shape: "B", expected: ["navigation", "search", "model"] },
] as const)("launches the installed clone with shape $shape and the model worker", ({ shape, expected }) => {
  const runtime = compiled("../../../src/backend/app/composition/dashboard/runtime-resources.ts");
  const call = /createComposedDashboardReadHost\(\{[^}]+\}\)/u.exec(runtime)?.[0];
  const source = instrumentG4Host(compiled("../../../src/backend/storage/sqlite/dashboard-read-host.ts"), LANES[shape]);
  const setup = /const names=.*?const navigationStart=/u.exec(source)?.[0].split("const navigationStart=")[0];
  if (!call || !setup) throw new Error("missing dashboard launch");
  const started: string[] = [];
  runInNewContext(call, { admission: {}, database: {}, clock: {}, createComposedDashboardReadHost(input: unknown) {
    runInNewContext(setup, { input, owner: {}, database: {}, prepareReadLaneStart: (_owner: unknown, _database: unknown, name: string) => started.push(name) });
  } });
  expect(started).toEqual(expected);
});

it("instruments the compiled model launch, notification refresh and model step for G4", () => {
  const model = instrumentModelLaunch(compiled("../../../src/backend/storage/sqlite/dashboard-read-host.ts"));
  expect(model).toContain('lane.name === "model"');
  const refresh = instrumentNotificationRefresh(compiled("../../../src/backend/runs/projections/read-model/notification-view.ts"));
  expect(refresh).toContain('globalThis[Symbol.for("relay.g4.refresh")]');
  expect(() => transformSync(refresh, { loader: "js", format: "esm" })).not.toThrow();
  const step = instrumentModelStep(compiled("../../../src/backend/storage/sqlite/read-model/model-lane.ts"));
  expect(step).toContain('.step(provedModelStep,');
  expect(() => transformSync(step, { loader: "js", format: "esm" })).not.toThrow();
});
