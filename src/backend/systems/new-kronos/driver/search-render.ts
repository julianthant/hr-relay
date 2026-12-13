export interface SlatRenderFact {
  readonly label: string;
  readonly cardRendered: boolean;
}

export type SearchRenderVerdict = "results" | "hydrating" | "absent";

const UNINTERPOLATED_BINDING = "{{";

export function slatRenderComplete(slat: SlatRenderFact): boolean {
  return slat.cardRendered && slat.label.trim().length > 0 && !slat.label.includes(UNINTERPOLATED_BINDING);
}

export function judgeSearchRender(slats: readonly SlatRenderFact[]): SearchRenderVerdict {
  if (slats.length === 0) return "absent";
  return slats.every(slatRenderComplete) ? "results" : "hydrating";
}

const SLAT_IDENTITY = /^Name\s+(.+?)\s+ID\s+(\d{6,10})$/u;

export function parseSlatIdentity(
  label: string,
): Readonly<{ displayName: string; employeeId: string }> | null {
  const match = SLAT_IDENTITY.exec(label.replace(/\s+/gu, " ").trim());
  if (match === null) return null;
  const [, displayName = "", employeeId = ""] = match;
  if (/\bID \d{6,10}(?!\d)/u.test(displayName)) return null;
  return Object.freeze({ displayName, employeeId });
}
