import "./dashboard-background-read-worker.js";
import { runReadLaneWorker } from "./dashboard-read-lane-worker.js";

performance.mark("lane-modules-loaded");
runReadLaneWorker();
