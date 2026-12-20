import assert from "node:assert/strict";
import { it } from "vitest";
import { seededActorLabel } from "../../../../../src/backend/app/composition/dashboard/seeded-reads.js";
import { ConfigSchema } from "../../../../../src/models/config/schema.js";
import { ProfileAccountSchema } from "../../../../../src/models/profiles/public-profile.js";
import { LOCAL_OPERATOR_ACTOR_ID, LocalOperatorActorSchema } from "../../../../../src/rules/identity/ids.js";

const contractActor = ConfigSchema.shape.actor.parse(undefined);

it("projects the contract actor for an unnamed sample entry", () => {
  const account = ProfileAccountSchema.parse({});
  assert.equal(account.name, undefined);
  assert.deepEqual(LocalOperatorActorSchema.parse({ id: LOCAL_OPERATOR_ACTOR_ID, label: seededActorLabel(account) }), contractActor);
});

it("keeps a named sample entry as the actor label", () => {
  const account = ProfileAccountSchema.parse({ name: "Sam Sample" });
  assert.equal(seededActorLabel(account), "Sam Sample");
});

it("refuses a blank sample actor label", () => {
  assert.throws(() => seededActorLabel(ProfileAccountSchema.parse({ name: "" })),
    (error: unknown) => error instanceof Error && error.name === "ZodError");
});
