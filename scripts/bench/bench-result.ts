import { z } from "zod";

export function trials(count: number) {
  return z.array(z.number()).length(z.int().positive().parse(count));
}

export function measurement<T, Input = unknown>(parse: (value: Input) => T) {
  return z.transform((value: Input, context) => {
    try { return parse(value); }
    catch (error) {
      context.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  });
}

export function benchResultSchema<Plan extends z.ZodRawShape>(plan: Plan) {
  if (!Object.keys(plan).length) throw new Error("FAIL: benchmark plan missing");
  return z.strictObject(plan);
}

export function benchVerdict(result: z.ZodSafeParseResult<unknown>) {
  if (result.success) return { verdict: "PASS" } as const;
  const reason = result.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join(", ");
  return { verdict: "FAIL", reason } as const;
}

export class BenchResultError extends Error {}

export function runBench<Plan extends z.ZodRawShape>(name: string, plan: Plan, values: unknown) {
  const result = benchResultSchema(plan).safeParse(values);
  if (result.success) return result.data;
  throw new BenchResultError(`FAIL ${name}: ${benchVerdict(result).reason}`, { cause: result.error });
}
