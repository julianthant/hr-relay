import { readWorkStudyAssignmentTask } from "./tasks/read-work-study-assignment.js";
import { readExactTransactionTask } from "./tasks/read-exact-transaction.js";
import { readTransactionEmployeeTask } from "./tasks/read-transaction-employee.js";
import { readEmergencyContactsTask } from "./tasks/read-emergency-contacts.js";
import { readContactsWithOtherPhonesTask } from "./tasks/read-contacts-with-other-phones.js";
import { stageEmergencyContactTask } from "./tasks/stage-emergency-contact.js";
import { probeEmergencyContactTask } from "./tasks/match-emergency-contact-plan.js";
import { verifyEmergencyContactTask } from "./tasks/verify-emergency-contact-plan.js";
import { saveEmergencyContactTask } from "./tasks/save-emergency-contact.js";
import { readHireReceiptTask } from "./tasks/read-hire-receipt.js";
import { readHireFindingsTask } from "./tasks/read-hire-findings.js";
import { matchHireTask } from "./tasks/match-hire.js";
import { verifyHireTask } from "./tasks/verify-hire.js";
import { stageHireTask } from "./tasks/stage-hire.js";
import { createHireTask } from "./tasks/create-hire.js";
import { searchPersonMatchTask } from "./tasks/search-person-match.js";
import { readPayPathPositionTask } from "./tasks/read-paypath-position.js";
import { stagePayPathWorkStudyTask } from "./tasks/stage-paypath-work-study.js";
import { submitPayPathWorkStudyTask } from "./tasks/submit-paypath-work-study.js";
import { matchPayPathWorkStudyTask } from "./tasks/match-paypath-work-study.js";
import { verifyPayPathWorkStudyTask } from "./tasks/verify-paypath-work-study.js";
import { compensationTasks } from "./compensation-tasks.js";

export const personnelTasks = Object.freeze({
  ...compensationTasks,
  readExactTransaction: readExactTransactionTask,
  readContactsWithOtherPhones: readContactsWithOtherPhonesTask,
  readEmergencyContacts: readEmergencyContactsTask, stageEmergencyContact: stageEmergencyContactTask,
  probeEmergencyContact: probeEmergencyContactTask, verifyEmergencyContact: verifyEmergencyContactTask, saveEmergencyContact: saveEmergencyContactTask,
  readHireReceipt: readHireReceiptTask, readHireFindings: readHireFindingsTask, matchHire: matchHireTask, verifyHire: verifyHireTask,
  stageHire: stageHireTask, createHire: createHireTask,
  readTransactionEmployee: readTransactionEmployeeTask,
  searchPersonMatch: searchPersonMatchTask,
  readWorkStudyAssignment: readWorkStudyAssignmentTask,
  readPayPathPosition: readPayPathPositionTask,
  stagePayPathWorkStudy: stagePayPathWorkStudyTask, submitPayPathWorkStudy: submitPayPathWorkStudyTask,
  probePayPathWorkStudy: matchPayPathWorkStudyTask, verifyPayPathWorkStudy: verifyPayPathWorkStudyTask,
});
