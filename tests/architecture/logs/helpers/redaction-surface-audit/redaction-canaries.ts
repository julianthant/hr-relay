export const REDACTION_CANARIES = Object.freeze({
  password: "Tr0ub4dor-CANARY-PASSWORD-3xk9qz",
  cookie: "PS_TOKEN=CANARYc0okie9f3a1b7d2e",
  storageState: "CANARYstorageState7d2e0a5c",
  privateKey: "CANARYprivateKey5a8cBEGINPRIVATE",
  credentialPath: "/Users/example/.auth-rebuild/duo-credential-CANARY-9f21.json",
  ssn: "666-45-8811",
  dob: "1899-02-30",
  personName: "Qwertzuiop Vbnmasdfghjkl",
  emplId: "10999881777",
} as const);

export type CanaryName = keyof typeof REDACTION_CANARIES;

export const ALL_CANARY_NAMES: readonly CanaryName[] = Object.freeze(
  Object.keys(REDACTION_CANARIES) as CanaryName[],
);


export const UNIVERSAL_CANARY_NAMES: readonly CanaryName[] = Object.freeze([
  "password",
  "cookie",
  "storageState",
  "privateKey",
  "credentialPath",
  "ssn",
  "dob",
] as const);

/** Every canary that appears verbatim in `text`, named. */
export function canariesIn(text: string, names: readonly CanaryName[] = ALL_CANARY_NAMES): readonly CanaryName[] {
  return names.filter((name) => text.includes(REDACTION_CANARIES[name]));
}
