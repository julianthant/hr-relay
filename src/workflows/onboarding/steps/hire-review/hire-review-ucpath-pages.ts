export const HIRE_SETUP_PAGES = [
      {
        id: "hire-setup",
        title: "Smart HR transaction setup",
        mode: "Fill form",
        nodeIds: ["hire-create", "concurrent-hire-create"],
        lines: [{ id: "setup", kind: "action", text: "Select the reviewed hire template, effective date and person.", nodeIds: ["hire-create", "concurrent-hire-create"] }],
        fields: [
          {
            id: "hire-setup-template",
            label: "Template",
            example: { by: "i9-route", values: { existing: "UC_CONC_HIRE" }, otherwise: "UC_FULL_HIRE" },
            transactionFields: [{ nodeId: "hire-create", kind: "output", fieldPath: "template" }, { nodeId: "concurrent-hire-create", kind: "output", fieldPath: "template" }],
            source: { origin: "Approved hire path", detail: "The prepared template corresponds to the approved new-hire or existing-person path.", chain: [] }
          },
          {
            id: "hire-setup-transaction-date",
            label: "Transaction date",
            example: "09/11/2026",
            transactionFields: [
              { nodeId: "hire-create", kind: "input", fieldPath: "employee.effectiveDate" },
              { nodeId: "concurrent-hire-create", kind: "input", fieldPath: "employee.effectiveDate" }
            ],
            source: { origin: "Approved hire path", detail: "Use the effective date from the reviewed hire data.", chain: [] }
          },
          {
            id: "hire-setup-action-reason",
            label: "Action reason",
            example: { by: "i9-route", values: { existing: "Concurrent Hire - Non Dual Emp" }, otherwise: "Hire - No Prior UC Affiliation" },
            transactionFields: [{ nodeId: "hire-create", kind: "output", fieldPath: "reason" }, { nodeId: "concurrent-hire-create", kind: "output", fieldPath: "reason" }],
            source: { origin: "Approved hire path", detail: "The prepared action reason corresponds to the approved hire path.", chain: [] }
          },
          {
            id: "hire-setup-employee-id",
            label: "Employee ID",
            example: "10000001",
            transactionFields: [{ nodeId: "concurrent-hire-create", kind: "input", fieldPath: "emplId" }],
            source: { origin: "Approved existing person", detail: "Use the confirmed or operator-chosen employee ID for the existing-person hire path.", chain: [] }
          }
        ]
      },
      {
        id: "personal-data",
        title: "Personal Data",
        mode: "Fill form",
        nodeIds: ["hire-create", "concurrent-hire-create"],
        lines: [
          {
            id: "personal",
            kind: "action",
            text: "For a new hire, fill and check legal and lived names, identifiers, contact details and the verified Tracker profile.",
            nodeIds: ["hire-create"]
          },
          { id: "existing-person", kind: "check", text: "For an existing person, use the confirmed or operator-chosen identity.", nodeIds: ["concurrent-hire-create"] }
        ],
        fields: [
          {
            id: "personal-data-legal-first-name",
            label: "Legal first name",
            example: "Bea",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.firstName" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-legal-last-name",
            label: "Legal last name",
            example: "Morrow",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.lastName" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-legal-middle-name",
            label: "Legal middle name",
            example: "Avery",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.middleName" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-preferred-first-name",
            label: "Preferred first name",
            example: "Bea",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.preferredFirstName" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-preferred-last-name",
            label: "Preferred last name",
            example: "Morrow",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.preferredLastName" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-preferred-middle-name",
            label: "Preferred middle name",
            example: "Avery",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.preferredMiddleName" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-date-of-birth",
            label: "Date of birth",
            example: "01/14/2000",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.dob" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-national-id",
            label: "National ID",
            example: "Not provided",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.ssn" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-address",
            label: "Address",
            example: "123 Example St",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.address" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-address-line-2",
            label: "Address line 2",
            example: "Unit 2",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.addressLine2" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-city",
            label: "City",
            example: "San Diego",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.city" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-state",
            label: "State",
            example: "CA",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.state" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-postal-code",
            label: "Postal code",
            example: "92093",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.postalCode" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-phone",
            label: "Phone",
            example: "619-555-0100",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.phone" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-phone-type",
            label: "Phone type",
            constant: { nodeIds: ["hire-create"], value: "Mobile - Personal" },
            source: { origin: "Workflow rule", detail: "When a phone is supplied, use the personal mobile phone type.", chain: [] }
          },
          {
            id: "personal-data-preferred-phone",
            label: "Preferred phone",
            constant: { nodeIds: ["hire-create"], value: true },
            example: "Checked when a phone is supplied",
            source: { origin: "Workflow rule", detail: "Mark the supplied personal mobile phone as preferred.", chain: [] }
          },
          {
            id: "personal-data-email-type",
            label: "Email type",
            constant: { nodeIds: ["hire-create"], value: "Home" },
            source: { origin: "Workflow rule", detail: "Use the home email type for the reviewed email address.", chain: [] }
          },
          {
            id: "personal-data-email",
            label: "Email",
            example: "bea.morrow@example.test",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "employee.email" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire values from CRM and the captured roster row.", chain: [] }
          },
          {
            id: "personal-data-tracker-profile-id",
            label: "Tracker Profile ID",
            example: "900001",
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "profileId" }],
            source: {
              origin: "Verified I-9 profile",
              detail: "Use the profile ID verified by the completed I-9 creation path.",
              chain: [],
              read: { stepKey: "i9-creation", page: "Remote - Section 1 Only", field: "Profile ID" }
            }
          }
        ]
      }
] as const;
