import { createModelConnection } from "./read-model/model-connection.js";
import type { ModelFrame } from "./read-model/model-protocol.js";

type Listener = (frame: ModelFrame) => void;

export function dashboardModelEvents() {
  const connection = createModelConnection();
  const listeners = new Set<Listener>();
  return {
    ...connection,
    onModelFrame(this: void, listener: Listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(frame: ModelFrame) {
      connection.publish(frame);
      for (const listener of listeners) listener(frame);
    },
    detach(state: "rebuilding" | "degraded", failure: Error) {
      connection.detach(state, failure);
      for (const listener of listeners) listener({ state });
    },
  };
}
