import {
  DashboardDayWireSchema,
  type DashboardDayWire,
} from "../../src/models/dashboard/projection.js";
import { SpanEventWireSchema } from "../../src/models/events/span-wire.js";
import { readTimelineRecords } from "../../src/backend/storage/events/timeline-reader.js";
import type { PerfFixture } from "./dashboard-fixture.js";

interface Timing {
  readonly iterations: number;
  readonly medianMs: number;
  readonly p95Ms: number;
}

export function timeIt(iterations: number, work: () => void): Timing {
  work();
  const samples: number[] = [];
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now();
    work();
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(0.95 * samples.length));
  return {
    iterations,
    medianMs: round(samples[Math.floor((samples.length - 1) / 2)]),
    p95Ms: round(samples[rank - 1]),
  };
}

export function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function countParses<Result>(schema: { parse: (input: unknown) => unknown }, work: () => Result) {
  const original = schema.parse.bind(schema);
  const ownDescriptor = Object.getOwnPropertyDescriptor(schema, "parse");
  let parses = 0;
  Object.defineProperty(schema, "parse", {
    configurable: true,
    enumerable: ownDescriptor?.enumerable ?? false,
    writable: true,
    value: (input: unknown): unknown => {
      parses += 1;
      return original(input);
    },
  });
  try {
    return { value: work(), parses };
  } finally {
    if (ownDescriptor === undefined) delete (schema as Partial<typeof schema>).parse;
    else Object.defineProperty(schema, "parse", ownDescriptor);
  }
}

export function countDayWireParses<Result>(work: () => Result) {
  return countParses(DashboardDayWireSchema, work);
}

export function countSpanEventParses<Result>(work: () => Result) {
  return countParses(SpanEventWireSchema, work);
}

export function selfCheckDayWireParseSpy(wire: DashboardDayWire): void {
  const probe = countDayWireParses(() => DashboardDayWireSchema.parse(wire));
  if (probe.parses !== 1) {
    throw new Error(
      `the day-wire parse spy observed ${String(probe.parses)} parses while this harness performed exactly `
      + "one; it is not installed, and a zero reported for the patch row below would prove nothing",
    );
  }
}

export function selfCheckSpanEventParseSpy(fixture: PerfFixture): void {
  const record = readTimelineRecords(fixture.runDetail.timeline).records.find((entry) => entry.payload.kind === "span");
  if (record?.payload.kind !== "span") throw new Error("the span parse spy needs one real fixture event");
  const event = record.payload.event;
  const probe = countSpanEventParses(() => SpanEventWireSchema.parse(event));
  if (probe.parses !== 1) {
    throw new Error(
      `the span-event parse spy observed ${String(probe.parses)} parses while the harness performed exactly one; `
      + "a zero on the logs GET would prove nothing",
    );
  }
}
