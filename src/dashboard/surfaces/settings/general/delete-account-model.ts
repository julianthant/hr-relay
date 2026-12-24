export type DeleteAccountPresentation =
  | { state: "unavailable" }
  | { state: "ready"; onConfirm: () => void }
  | { state: "deleting" }
  | { state: "refused" | "uncertain"; message: string };

export type AccountDeletionControl = Readonly<{ owner: string; presentation: DeleteAccountPresentation }>;
