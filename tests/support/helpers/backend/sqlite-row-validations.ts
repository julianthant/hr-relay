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

function instrument(schema: ZodType, current: () => ReadCounts | undefined) {
  for (const method of ["parse", "safeParse"] as const) {
    const invoke = schema[method].bind(schema);
    Object.defineProperty(schema, method, { configurable: true, writable: true, enumerable: false,
      value(...args: Parameters<ZodType["parse"]>): unknown {
        const [input] = args;
        const counts = current();
        if (counts && rowInput(input)) addCount(counts[method], schemaName(schema, input));
        return invoke(...args);
      },
    });
  }
}

export function installRowValidations(z: typeof import("zod").z) {
  let active: ReadCounts | undefined;
  const previous = z.config().postProcessor;
  z.config({ postProcessor(instance: unknown) {
    previous?.(instance);
    if (!(instance instanceof z.ZodType)) return;
    instrument(instance, () => active);
  } });
  return {
    start(counts: ReadCounts) { assert.equal(active, undefined); active = counts; },
    stop() { active = undefined; },
    restore() {
      if (previous) z.config({ postProcessor: previous });
      else delete z.config().postProcessor;
    },
  };
}

export type RowValidations = ReturnType<typeof installRowValidations>;
