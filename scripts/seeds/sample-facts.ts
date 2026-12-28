import { z } from "zod";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import type { RunRecord } from "../../src/models/run/record.js";
import { EidSchema, type Eid } from "../../src/rules/identity/ids.js";

export type SamplePerson = Readonly<{ name: string; eid: string; email: string }>;

export type SampleFacts = Readonly<{
  input: unknown;
  name: string;
  emplId: Eid;
  dayBefore: (days: number) => string;
  observedAt: string;
}>;

export type SampleOutputs = Readonly<Record<string, (bound: unknown, facts: SampleFacts) => unknown>>;

export const absentCell = { state: "absent", reason: "the sample page shows no value" } as const;
export const presentCell = <Value extends string>(value: Value) => ({ state: "present", value }) as const;

const NamedInput = z.object({ name: z.string().min(1) });
const EmployeeInput = z.object({ emplId: EidSchema });

export function usDay(day: string): string {
  const [year, month, date] = z.iso.date().parse(day).split("-");
  return `${String(month)}/${String(date)}/${String(year)}`;
}

export function sampleFacts(run: RunRecord, person: SamplePerson): Omit<SampleFacts, "observedAt"> {
  const input = run.input.parsed.value;
  const named = NamedInput.safeParse(input), employee = EmployeeInput.safeParse(input);
  const ranOn = Date.parse(`${searchPartitionDay(new Date(run.envelope.enqueuedAt))}T00:00:00.000Z`);
  return {
    input,
    name: named.success ? named.data.name : person.name,
    emplId: employee.success ? employee.data.emplId : EidSchema.parse(person.eid),
    dayBefore: days => new Date(ranOn - days * 86_400_000).toISOString().slice(0, 10),
  };
}
