import { z } from "zod";

/** Ref data-intake-and-edit-data's header normalization — one definition, used everywhere. */
export function normalizeHeader(header: string): string {
  return header.trim().toLowerCase().replace(/\s+/g, " ");
}

export const SsnSchema = z.string().regex(/^\d{9}$/, "SSN must be nine digits");
