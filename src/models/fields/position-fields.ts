import { auditedText } from "./field-coercers.js";

export const LEGACY_LOOSE_WIDTH =
  "legacy stores this as free text across its call sites; the consuming migration must scan its real "
  + "fixtures through this schema and report every rejection before a narrower shape is adopted";

export const positionFields = Object.freeze({
  deptId: auditedText({
    id: "deptId",
    label: "Department ID",
    aliases: ["Dept ID", "Department ID", "DeptID", "Department Number", "Dept"],
    examples: ["012345"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote:
      "legacy separations reads this from UCPath as free text while onboarding validates 4–6 digits; the two "
      + "have never been reconciled against real rows",
  }),
  department: auditedText({
    id: "department",
    label: "Department",
    aliases: ["Department", "Department Name", "Dept Name", "Department Description"],
    examples: ["Housing Dining Hospitality"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  departmentCode: auditedText({
    id: "departmentCode",
    label: "Department Code",
    aliases: ["Department Code", "Dept Code"],
    examples: ["HDH"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  jobTitle: auditedText({
    id: "jobTitle",
    label: "Job Title",
    aliases: ["Job Title", "Title", "Position Title"],
    examples: ["Dining Assistant"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  jobCode: auditedText({
    id: "jobCode",
    label: "Job Code",
    aliases: ["Job Code", "Jobcode"],
    examples: ["004920"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  jobDescription: auditedText({
    id: "jobDescription",
    label: "Job Description",
    aliases: ["Job Description", "Job Desc"],
    examples: ["FOOD SVC WORKER"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  positionNumber: auditedText({
    id: "positionNumber",
    label: "Position Number",
    aliases: ["Position Number", "Position #", "Position"],
    examples: ["40123456"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  appointment: auditedText({
    id: "appointment",
    label: "Appointment",
    aliases: ["Appointment", "Appointment Type"],
    examples: ["Casual/Restricted"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  recruitmentNumber: auditedText({
    id: "recruitmentNumber",
    label: "Recruitment Number",
    aliases: ["Recruitment Number", "Recruitment #", "Requisition"],
    examples: ["JR123456"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  workLocation: auditedText({
    id: "workLocation",
    label: "Work Location",
    aliases: ["Work Location", "Location"],
    examples: ["Sixth College"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
});

export const organizationFields = Object.freeze({
  viceChancellor: auditedText({
    id: "viceChancellor",
    label: "Vice Chancellor",
    aliases: ["Vice Chancellor", "VC"],
    examples: ["Student Affairs"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  viceChancellorCode: auditedText({
    id: "viceChancellorCode",
    label: "Vice Chancellor Code",
    aliases: ["Vice Chancellor Code", "VC Code"],
    examples: ["VCSA"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  employeeStatus: auditedText({
    id: "employeeStatus",
    label: "Employee Status",
    aliases: ["Employee Status", "HR Status", "Status"],
    examples: ["Active"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote:
      "the rebuild's own `UcpathCandidate.employeeStatus` is already a closed enum read from UCPath; an intake "
      + "column carries whatever the operator's export spells, and the two have not been reconciled",
  }),
});
