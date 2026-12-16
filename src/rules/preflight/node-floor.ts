import { z } from "zod";

const NodeFloorSchema = z.string().regex(/^>=\d+\.\d+\.\d+$/u);

export function nodeMeetsFloor(version: string, engine: string): boolean {
  const required = NodeFloorSchema.parse(engine).slice(2).split(".").map(Number);
  const actual = z.string().regex(/^\d+\.\d+\.\d+/u).parse(version).split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const actualPart = actual[index];
    const requiredPart = required[index];
    if (actualPart === undefined || requiredPart === undefined) throw new Error("Node version tuple is incomplete");
    if (actualPart !== requiredPart) return actualPart > requiredPart;
  }
  return true;
}
