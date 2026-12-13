import { DatabaseSync } from "node:sqlite";
import { benchPath } from "./bench-workspace.js";

export function benchDatabase(path: string, options: ConstructorParameters<typeof DatabaseSync>[1] = {}) {
  return new DatabaseSync(benchPath(path), options);
}
