import { unlinkSync } from "node:fs";
import { fsyncPath } from "../../private-path.js";

export function finishProfileControlVersionUpgrade(control: string, intentPath: string): void {
  unlinkSync(intentPath);
  fsyncPath(control);
}
