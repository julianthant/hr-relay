import { stripVTControlCharacters } from "node:util";

export function maskTestDiagnostic(message: string, temp: string | RegExp, root: string): string {
  return stripVTControlCharacters(message).replaceAll(temp, "<tmp>").replaceAll(root, "<root>");
}
