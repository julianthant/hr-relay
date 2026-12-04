import { catalogEntry, EmptyParametersSchema } from "./error-catalog-entry.js";

export const ASSISTANT_ERRORS = Object.freeze({
  ASSISTANT_INVALID: catalogEntry("The assistant could not use that reply. Send your message again.", EmptyParametersSchema),
  ASSISTANT_CONTEXT_UNAVAILABLE: catalogEntry("Workflow details did not load, so there was no reply. Send again.", EmptyParametersSchema),
  ASSISTANT_CONTEXT_STALE: catalogEntry("The assistant is out of date. Reload the page, then ask again.", EmptyParametersSchema),
  CHATGPT_ASSISTANT_REFUSED: catalogEntry("The assistant declined that request.", EmptyParametersSchema),
  ASSISTANT_MODEL_UNAVAILABLE: catalogEntry("That model is not available on your ChatGPT account. Pick another model.", EmptyParametersSchema),
  ASSISTANT_RESPONSE_REFUSED: catalogEntry("The assistant declined that request.", EmptyParametersSchema),
  ASSISTANT_RESPONSE_INCOMPLETE: catalogEntry("The reply stopped partway. Send your message again.", EmptyParametersSchema),
  ASSISTANT_RESPONSE_FAILED: catalogEntry("The assistant could not reply. Send your message again.", EmptyParametersSchema),
  ASSISTANT_MODEL_CHANGED: catalogEntry("The model or ChatGPT account changed mid-reply. Send it again.", EmptyParametersSchema),
  ASSISTANT_USAGE_LIMIT: catalogEntry("Your ChatGPT messages are used up for now. Try again later.", EmptyParametersSchema),
  ASSISTANT_PLAN_DISABLED: catalogEntry("Your ChatGPT plan can’t be used here.", EmptyParametersSchema),
  ASSISTANT_ACCOUNT_EXPIRED: catalogEntry("Reconnect ChatGPT to use the assistant.", EmptyParametersSchema),
  ASSISTANT_UNAVAILABLE: catalogEntry("The assistant is not available right now. Try again later.", EmptyParametersSchema),
  ASSISTANT_READ_UNAVAILABLE: catalogEntry("Run details are unavailable. Check the run in Logs.", EmptyParametersSchema),
  ASSISTANT_READ_STALE: catalogEntry("The run changed. Ask again.", EmptyParametersSchema),
  ASSISTANT_USAGE_LOG_UNAVAILABLE: catalogEntry("Usage could not be logged.", EmptyParametersSchema),
  ASSISTANT_HISTORY_UNAVAILABLE: catalogEntry("Chat history didn’t load. Refresh to try again.", EmptyParametersSchema),
  ASSISTANT_HISTORY_UNSAVED: catalogEntry("Chat not saved. Sending is paused.", EmptyParametersSchema),
  ASSISTANT_CHAT_FULL: catalogEntry("This chat is too long. Start a new chat.", EmptyParametersSchema),
  ASSISTANT_CHAT_LIMIT: catalogEntry("Delete an old chat before starting another.", EmptyParametersSchema),
  ASSISTANT_HISTORY_FULL: catalogEntry("Chat history is full. Delete an old chat.", EmptyParametersSchema),
  ASSISTANT_CONVERSATION_STALE: catalogEntry("This chat changed elsewhere and was reloaded.", EmptyParametersSchema),
  ASSISTANT_OUTCOME_UNKNOWN: catalogEntry("It is unclear whether this finished. Check before asking again.", EmptyParametersSchema),
  ASSISTANT_CONVERSATION_BUSY: catalogEntry("This chat is still waiting for a reply.", EmptyParametersSchema),
  ASSISTANT_ATTACHMENT_UNSUPPORTED: catalogEntry("This file type can’t be attached. Use an image, PDF, text or spreadsheet.", EmptyParametersSchema),
  ASSISTANT_ATTACHMENT_INVALID: catalogEntry("This file could not be read. Check it is not damaged.", EmptyParametersSchema),
  ASSISTANT_ATTACHMENT_TOO_LARGE: catalogEntry("This file is too large to attach.", EmptyParametersSchema),
  ASSISTANT_ATTACHMENT_BUSY: catalogEntry("Another file is still uploading. Try again when it finishes.", EmptyParametersSchema),
  ASSISTANT_ATTACHMENT_TIMEOUT: catalogEntry("The file upload took too long. Attach it again.", EmptyParametersSchema),
  ASSISTANT_ATTACHMENT_UNAVAILABLE: catalogEntry("An attached file is no longer available. Attach it again.", EmptyParametersSchema),
  ASSISTANT_ATTACHMENT_STORAGE_LIMIT: catalogEntry("Chat attachments are full. Delete an old chat first.", EmptyParametersSchema),
  ASSISTANT_CANCELLED: catalogEntry("The assistant request was cancelled.", EmptyParametersSchema),
  ASSISTANT_LIMIT: catalogEntry("That took the assistant too many steps. Ask for something smaller.", EmptyParametersSchema),
  ASSISTANT_SUBJECT_REQUIRED: catalogEntry("Select one person before preparing a proposal.", EmptyParametersSchema),
  ASSISTANT_VALUE_NEEDS_SOURCE: catalogEntry("Provide the exact value or a source for it.", EmptyParametersSchema),
  ASSISTANT_EDIT_STALE: catalogEntry("This changed since I read it. Ask again to use the current value.", EmptyParametersSchema),
  ASSISTANT_UNDO_STALE: catalogEntry("Not undone: changed since.", EmptyParametersSchema),
  ASSISTANT_UNDO_PRIOR_UNPROVED: catalogEntry("Not undone: the previous spreadsheet contents could not be verified.", EmptyParametersSchema),
  ASSISTANT_EDIT_REFUSED: catalogEntry("Relay could not apply this edit.", EmptyParametersSchema),
  ASSISTANT_WATCH_TARGET_REQUIRED: catalogEntry("Which run or batch should I watch or unwatch?", EmptyParametersSchema),
  ASSISTANT_SPREADSHEET_REFUSED: catalogEntry("Spreadsheets refused this change. Review the workbook there.", EmptyParametersSchema),
  ASSISTANT_PROPOSAL_REFUSED: catalogEntry("The plan refused this proposal. Review it in Run.", EmptyParametersSchema),
  ASSISTANT_PROPOSAL_EXPIRED: catalogEntry("This card expired. Ask again for a new one.", EmptyParametersSchema),
  ASSISTANT_PROPOSAL_CHANGED: catalogEntry("This changed after you reviewed it. Ask for a new proposal.", EmptyParametersSchema),
  ASSISTANT_ROW_INVALID_STATE: catalogEntry("The run can’t do this in its current state. Nothing was changed.", EmptyParametersSchema),
  ASSISTANT_ROW_TARGET_GONE: catalogEntry("The run no longer exists. Nothing was changed.", EmptyParametersSchema),
  ASSISTANT_ROW_POLICY_REFUSED: catalogEntry("Relay’s rules refused this. Nothing was changed.", EmptyParametersSchema),
  ASSISTANT_ROW_STORAGE_UNAVAILABLE: catalogEntry("Storage could not take this right now. Nothing was changed.", EmptyParametersSchema),
  ASSISTANT_ROW_UNAVAILABLE: catalogEntry("This action is not available yet. Nothing was changed.", EmptyParametersSchema),
  CHATGPT_CONNECT_FAILED: catalogEntry(
    "ChatGPT did not connect. Try again.",
    EmptyParametersSchema,
  ),
  CHATGPT_DISCONNECT_FAILED: catalogEntry(
    "ChatGPT did not disconnect. Try again.",
    EmptyParametersSchema,
  ),
  CHATGPT_AUTH_BUSY: catalogEntry(
    "A ChatGPT sign-in is already in progress.",
    EmptyParametersSchema,
  ),
  CHATGPT_AUTH_CANCELLED: catalogEntry(
    "ChatGPT sign-in was cancelled.",
    EmptyParametersSchema,
  ),
  CHATGPT_AUTH_EXPIRED: catalogEntry(
    "ChatGPT sign-in expired. Start a new sign-in.",
    EmptyParametersSchema,
  ),
  CHATGPT_AUTH_INVALID: catalogEntry(
    "The ChatGPT sign-in response could not be verified.",
    EmptyParametersSchema,
  ),
  CHATGPT_AUTH_UNAVAILABLE: catalogEntry(
    "ChatGPT sign-in is unavailable. Try again later.",
    EmptyParametersSchema,
  ),
  CHATGPT_ACCOUNT_EXPIRED: catalogEntry(
    "The ChatGPT session expired. Sign in again.",
    EmptyParametersSchema,
  ),
  CHATGPT_RENEWAL_REFUSED: catalogEntry(
    "ChatGPT reconnect is not allowed on this copy.",
    EmptyParametersSchema,
  ),
  CHATGPT_PLAN_DISABLED: catalogEntry(
    "Your ChatGPT plan can't be used here.",
    EmptyParametersSchema,
  ),
  CHATGPT_USAGE_LIMIT: catalogEntry(
    "ChatGPT usage limit reached. Try again later.",
    EmptyParametersSchema,
  ),
  CHATGPT_USAGE_UNAVAILABLE: catalogEntry(
    "ChatGPT usage could not be checked. Keep the connection and try later.",
    EmptyParametersSchema,
  ),
  CHATGPT_MODEL_UNAVAILABLE: catalogEntry(
    "That model is unavailable for this ChatGPT connection. Pick another.",
    EmptyParametersSchema,
  ),
  CHATGPT_MODELS_UNAVAILABLE: catalogEntry(
    "The ChatGPT models could not be read. Try again.",
    EmptyParametersSchema,
  ),
  CHATGPT_CONNECTION_FAILED: catalogEntry(
    "The ChatGPT connection could not be verified. Try again.",
    EmptyParametersSchema,
  ),
  CHATGPT_CONNECTION_CANCELLED: catalogEntry(
    "The ChatGPT connection check was cancelled. Check again later.",
    EmptyParametersSchema,
  ),
  CHATGPT_REQUEST_REJECTED: catalogEntry(
    "ChatGPT rejected Relay’s request. Check the details before retrying.",
    EmptyParametersSchema,
  ),
  CHATGPT_RATE_LIMITED: catalogEntry(
    "ChatGPT is limiting requests. Keep the connection and wait before trying again.",
    EmptyParametersSchema,
  ),
  CHATGPT_DIAGNOSTICS_UNAVAILABLE: catalogEntry(
    "The ChatGPT request failed and its details could not be saved.",
    EmptyParametersSchema,
  ),
  CHATGPT_OCR_INVALID: catalogEntry(
    "The OCR request is invalid.",
    EmptyParametersSchema,
  ),
  CHATGPT_OCR_FAILED: catalogEntry(
    "ChatGPT could not complete the OCR request.",
    EmptyParametersSchema,
  ),
  CHATGPT_OCR_INCOMPLETE: catalogEntry(
    "ChatGPT returned an incomplete OCR response.",
    EmptyParametersSchema,
  ),
  CHATGPT_OCR_CANCELLED: catalogEntry(
    "The OCR request was cancelled.",
    EmptyParametersSchema,
  ),
  CHATGPT_RESOURCE_CLOSURE_UNPROVED: catalogEntry(
    "ChatGPT resources may not have closed. Keep this profile stopped.",
    EmptyParametersSchema,
  ),
  CHATGPT_SERVICE_CLOSED: catalogEntry(
    "The ChatGPT account service is closed.",
    EmptyParametersSchema,
  ),
  CHATGPT_CREDENTIAL_UNAVAILABLE: catalogEntry(
    "ChatGPT credentials could not be read or saved safely.",
    EmptyParametersSchema,
  ),
  CHATGPT_CREDENTIAL_BUSY: catalogEntry(
    "ChatGPT credentials are in use by another operation.",
    EmptyParametersSchema,
  ),
  CHATGPT_CREDENTIAL_CONFLICT: catalogEntry(
    "The ChatGPT account changed. Reload its state and try again.",
    EmptyParametersSchema,
  ),
  CHATGPT_CREDENTIAL_UNCERTAIN: catalogEntry(
    "The ChatGPT credential change could not be confirmed. Reload and try again.",
    EmptyParametersSchema,
  ),
  ASSISTANT_AUTHORITY_INVALID: catalogEntry(
    "The assistant’s permission could not be read. Nothing was done.",
    EmptyParametersSchema,
  ),
  ASSISTANT_MODEL_PROPOSAL_REFUSED: catalogEntry(
    "The proposal was refused. Nothing was done.",
    EmptyParametersSchema,
  ),
  ASSISTANT_PROPOSAL_MISMATCH: catalogEntry(
    "The proposal does not match this action. Nothing was done.",
    EmptyParametersSchema,
  ),
  ASSISTANT_UNCLASSIFIED: catalogEntry(
    "The assistant cannot do this action. Nothing was done.",
    EmptyParametersSchema,
  ),
  ASSISTANT_OPTIONS_UNBOUND: catalogEntry(
    "This action’s options cannot be matched exactly. Nothing was done.",
    EmptyParametersSchema,
  ),
  ASSISTANT_SUBJECT_MISMATCH: catalogEntry(
    "This action’s person does not match. Nothing was done.",
    EmptyParametersSchema,
  ),
  ASSISTANT_BINDING_STALE: catalogEntry(
    "The approval no longer matches this action. Nothing was done.",
    EmptyParametersSchema,
  ),
  ASSISTANT_UNKNOWN_NOT_REPLAYABLE: catalogEntry(
    "An unclear result cannot be repeated. Check it before doing more.",
    EmptyParametersSchema,
  ),
  ASSISTANT_EFFECT_UNDERSTATED: catalogEntry(
    "This does more than the assistant described. Nothing was done.",
    EmptyParametersSchema,
  ),
});
