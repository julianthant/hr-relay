import { UcpathContactRefusedError } from "../../../models/systems/ucpath/emergency-contacts.js";
import { PlanApprovedEmergencyContact } from "../../../models/workflows/emergency-contact-member/read-contact-plan.js";
import { contactEffect, contactPlanChanges, defaultEmergencyContactCountry, planEmergencyContact } from "../../../rules/ucpath/emergency-contact.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const planApprovedEmergencyContactTask = defineTask(PlanApprovedEmergencyContact, {
  sessions: [], async run({ input, ctx }) {
    try {
      const plan = planEmergencyContact(input.contacts, defaultEmergencyContactCountry(contactEffect(input.contact)));
      const changes = contactPlanChanges(plan);
      const output = { target: { ...input.contact, plan }, changes,
        demotionLine: plan.state === "prepare" && plan.demotion !== null ? changes[0] : "No existing primary needs demotion",
        contactLine: changes.length === 1 ? changes[0] : changes[1] };
      ctx.recordData([{ direction: "read", field: "target", value: output.target }, { direction: "read", field: "changes", value: output.changes },
        { direction: "read", field: "demotionLine", value: output.demotionLine }, { direction: "read", field: "contactLine", value: output.contactLine }]);
      return output;
    } catch (cause) {
      if (cause instanceof UcpathContactRefusedError && (cause.code === "contact-plan-refused" || cause.code === "relationship-unmapped"
        || cause.code === "address-choice-unresolved")) {
        const summary = cause.code === "contact-plan-refused" && cause.cause instanceof Error
          ? `The approved contact plan was refused: ${cause.cause.message}`
          : "The approved contact plan could not be derived.";
        return ctx.fail(cause.code, summary, { cause });
      }
      throw cause;
    }
  },
});
