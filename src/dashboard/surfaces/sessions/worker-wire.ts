import type { z } from "zod";
import type {
  WorkerCardWireSchema,
  WorkerPoolWireSchema
} from "../../../models/dashboard/projection.js";

export type WorkerCardWire = z.infer<typeof WorkerCardWireSchema>;

export type WorkerPoolWire = z.infer<typeof WorkerPoolWireSchema>;

export type WorkerState = WorkerCardWire["state"];
