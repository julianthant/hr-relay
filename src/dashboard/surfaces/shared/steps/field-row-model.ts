import { displayExtractedDate } from "../../../lib/date-format.js";

export const fieldValueParts = (value: string): readonly string[] => displayExtractedDate(value).split(/(\b[A-Z]{2,}[A-Za-z\d]*-[A-Za-z\d-]+\b)/gu);
