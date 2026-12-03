import { UcpathReadContactsWithOtherPhones } from "../../../../models/systems/ucpath/read-contacts-with-other-phones.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { refuseContact } from "../contact-verdict.js";
import { ucpathDriver } from "../driver-declaration.js";

export const readContactsWithOtherPhonesTask = defineTask(ucpathDriver, UcpathReadContactsWithOtherPhones, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const result = UcpathReadContactsWithOtherPhones.output.parse({
      contacts: await ctx.driver.readContactsWithOtherPhones(input).catch(error => refuseContact(error, ctx.fail)),
    });
    ctx.recordData({ direction: "read", field: "contacts", value: result.contacts });
    return result;
  },
});
