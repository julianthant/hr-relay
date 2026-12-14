import { sanitizeDebugText } from "../../src/rules/redaction/redaction.js";

function causeCode(error: Error): string {
  const code = "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(code) ? code : "INTERNAL_FAILURE";
}

export function dashboardFailureCauses(error: unknown) {
  const pending = new Set<unknown>([error]);
  const causes: { code: string; message: string }[] = [];
  for (const cause of pending) {
    if (!(cause instanceof Error)) {
      causes.push({ code: "INTERNAL_FAILURE", message: typeof cause === "string" ? sanitizeDebugText(cause) : "non-error cause" });
      continue;
    }
    causes.push({ code: causeCode(cause), message: sanitizeDebugText(cause.message) });
    if (cause.cause !== undefined) pending.add(cause.cause);
    if (cause instanceof AggregateError) {
      const members: readonly unknown[] = cause.errors;
      for (const member of members) pending.add(member);
    }
  }
  return causes;
}
