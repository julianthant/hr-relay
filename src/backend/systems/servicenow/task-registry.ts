import { defineBrowserStore } from "../../../workflow-kit/task-registry.js";
import { servicenowSession } from "./session.js";
import { servicenowDriver } from "./driver-declaration.js";
import { readAttachmentTask } from "./tasks/read-attachment.js";
import { matchInquiryTask } from "./tasks/match-inquiry.js";
import { stageInquiryTask } from "./tasks/stage-inquiry.js";
import { submitInquiryTask } from "./tasks/submit-inquiry.js";

export const servicenowStore = defineBrowserStore("servicenow", servicenowDriver, servicenowSession, {
  readAttachment: readAttachmentTask, matchInquiry: matchInquiryTask, stageInquiry: stageInquiryTask, submitInquiry: submitInquiryTask,
});
