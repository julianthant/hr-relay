import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { createModelReplica } from "../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { createReadModel } from "../../../../src/backend/storage/sqlite/read-model/read-model.js";

export function lifecycleModel(database: AuthorityDatabase) {
  const host = createReadModel(request => {
    replica.request(request);
    if (request.kind === "model-tick" || request.kind === "model-open") queueMicrotask(step);
  });
  const replica = createModelReplica({ database, history: database, emit: host.publish });
  function step() {
    if (replica.step()) queueMicrotask(step);
  }
  return host.readModel;
}
