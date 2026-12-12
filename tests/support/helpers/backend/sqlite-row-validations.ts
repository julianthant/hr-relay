import assert from "node:assert/strict";
import type { ZodType } from "zod";
import { addCount, type ReadCounts } from "./sqlite-read-counts.js";

function rowInput(input: unknown): input is object {
  return typeof input === "object" && input !== null && (Reflect.getPrototypeOf(input) === null ||
    "terminal_run_json" in input || "request_digest" in input || "continuationOwnerRunId" in input);
}

function schemaName(schema: ZodType, input: object) {
  if (schema.type === "record") {
    if ("envelope_json" in input) return "run";
    if ("payload_json" in input) return "native";
    return "pragma";
  }
  const shape: unknown = Reflect.get(schema, "shape");
  if (typeof shape !== "object" || shape === null) return schema.type;
  return Object.keys(shape).join(",");
}

type Measurement = { counts: ReadCounts; normalized: Map<string, () => unknown> };

function instrument(schema: ZodType, current: () => Measurement | undefined) {
  let name: string | undefined;
  for (const method of ["parse", "safeParse"] as const) {
    const invoke = schema[method].bind(schema);
    Object.defineProperty(schema, method, { configurable: true, writable: true, enumerable: false,
      value(...args: Parameters<ZodType["parse"]>): unknown {
        const [input] = args;
        const measurement = current();
        if (!measurement) return invoke(...args);
        if (name === undefined && rowInput(input)) name = schemaName(schema, input);
        if (name === undefined) return invoke(...args);
        addCount(measurement.counts[method], name);
        const result = invoke(...args);
        if (method === "parse" && !measurement.normalized.has(name)) {
          measurement.normalized.set(name, () => schema.parse(result));
        }
        return result;
      },
    });
  }
}

export function installRowValidations(z: typeof import("zod").z) {
  let active: Measurement | undefined;
  const previous = z.config().postProcessor;
  z.config({ postProcessor(instance: unknown) {
    previous?.(instance);
    if (!(instance instanceof z.ZodType)) return;
    instrument(instance, () => active);
  } });
  return {
    start(counts: ReadCounts) { assert.equal(active, undefined); active = { counts, normalized: new Map() }; },
    repeatNormalized(name: string) {
      const repeat = active?.normalized.get(name);
      assert.ok(repeat);
      repeat();
    },
    stop() { active = undefined; },
    restore() {
      if (previous) z.config({ postProcessor: previous });
      else delete z.config().postProcessor;
    },
  };
}

export type RowValidations = ReturnType<typeof installRowValidations>;
