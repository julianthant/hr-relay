import assert from "node:assert/strict";
import type { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { createDeterministicCrmOnboardingDriver } from "../../../src/backend/systems/crm/driver/fake.js";
import { CrmReadHireData } from "../../../src/models/systems/crm/read-hire-data.js";
import { CrmReadOnboardingRecord } from "../../../src/models/systems/crm/read-onboarding-record.js";
import { CrmReadOnboardingDates } from "../../../src/models/systems/crm/read-onboarding-dates.js";
import { readHireDataTask } from "../../../src/backend/systems/crm/tasks/read-hire-data.js";
import { readHirePlanTask } from "../../../src/workflows/onboarding/tasks/read-hire-plan.js";
import { ONBOARDING_INPUT_EXAMPLE } from "../../../src/models/workflows/onboarding/input.js";
import { OnboardingReadHirePlan } from "../../../src/models/workflows/onboarding/read-hire-plan.js";
import { TaskRefusal, createSeparationTaskFixtures } from "../../support/helpers/separation-task-fixtures.js";
import { DataPointSchema } from "../../../src/rules/workflow/task-provenance.js";

export async function readCrmHirePlan(nodes: ReturnType<typeof descriptorRuntimeNodes>) {
  const source = nodes.find(node => node.id === "crm-source");
  const planNode = nodes.find(node => node.id === "hire-plan");
  assert.ok(source?.kind === "task" && planNode?.kind === "task");
  const driver = createDeterministicCrmOnboardingDriver({ record: CrmReadOnboardingRecord.example,
    dates: CrmReadOnboardingDates.example, hireData: CrmReadHireData.example });
  const read = await readHireDataTask.impl.run({ input: CrmReadHireData.input.parse(source.bind({ input: ONBOARDING_INPUT_EXAMPLE, outputs: {} })),
    ctx: { driver, signal: new AbortController().signal,
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      captureScreenshot: async () => { throw new Error("CRM fixture has no screenshot surface"); },
      fail: (code: string, message: string): never => { throw new TaskRefusal(code, message); },
      recordData: points => { for (const point of Array.isArray(points) ? points : [points]) DataPointSchema.parse(point); },
    } });
  const planContext = createSeparationTaskFixtures().taskContext();
  return readHirePlanTask.impl.run({ input: OnboardingReadHirePlan.input.parse(planNode.bind({ input: ONBOARDING_INPUT_EXAMPLE,
    outputs: { "crm-source": read } })), ctx: planContext.ctx });
}
